import "server-only";

/**
 * The daily sweep for expiring truck, trailer and driver documents.
 *
 * WHAT WAS WRONG
 *
 * Nothing about this job had ever reached the client. Two separate faults,
 * either one of which was enough on its own:
 *
 * 1. **It only sent WhatsApp**, to `ADMIN_WHATSAPP_NUMBER` and, for a
 *    driver's own documents, to that driver. That env var is empty by default
 *    (docker-compose.yml), so for every truck and trailer document the
 *    recipient set was empty: the job dutifully wrote a `Notification` row
 *    marked `failed` and delivered nothing, to nobody. Nothing was ever
 *    written to `UserNotification`, so the bell in the dashboard stayed
 *    silent too — even though Settings → Notifications offers "Documents
 *    expiring" as a thing you can subscribe to, and `NOTIFICATION_TIERS` has
 *    carried `document_expired` and `document_expiry_advance` all along.
 *    Both keys were dead: nothing in the app sent them.
 * 2. **Nothing called it.** See `src/lib/jobs/scheduler.ts`.
 *
 * WHAT IT DOES NOW
 *
 * Every due document goes through `notifyByTierKey`, which is how the rest of
 * the app notifies anybody: a row in the bell for every admin and supervisor
 * who has not turned that category off, a web push, and the office's own
 * email copy. WhatsApp is still sent when a number is configured, but it is
 * now the extra rather than the only channel — a document expiring is not
 * allowed to depend on a Chromium session being paired.
 *
 * The rules themselves (which days fire, custom days per document) are
 * unchanged and live in `@/lib/expiry-reminders`.
 */

import { format } from "date-fns";
import { prisma } from "@/lib/prisma";
import { notifyByTierKey } from "@/lib/notifications";
import {
  EXPIRY_FIELDS,
  isUnreportedExpiry,
  shouldSendExpiryReminder,
  type ExpiryEntityType,
} from "@/lib/expiry-reminders";

const AGENT_URL = process.env.AGENT_URL || "http://localhost:3001";
const ADMIN_WHATSAPP_NUMBER = process.env.ADMIN_WHATSAPP_NUMBER;

const ENTITY_LABELS: Record<ExpiryEntityType, string> = {
  truck: "🚛 Truck",
  trailer: "🚚 Trailer",
  driver: "👤 Driver",
};

/** Where the bell entry takes you — the record that needs renewing. */
const ENTITY_LINKS: Record<ExpiryEntityType, (id: string) => string> = {
  truck: (id) => `/fleet/trucks/${id}`,
  trailer: (id) => `/fleet/trailers/${id}`,
  driver: (id) => `/fleet/drivers/${id}`,
};

interface TrackedDocument {
  organizationId: string;
  entityType: ExpiryEntityType;
  entityId: string;
  entityLabel: string;
  field: string;
  documentLabel: string;
  expiryDate: Date;
  driverPhone: string | null;
}

export interface ExpiryRunResult {
  checked: number;
  notified: number;
  /**
   * Of those, the ones sent because nobody had ever been told — an expiry
   * that fell due while nothing was running the job. The first run after
   * this fix is nearly all catch-up; later runs should read zero.
   */
  caughtUp: number;
  errors: string[];
}

function daysUntil(date: Date, from: Date): number {
  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.floor((date.getTime() - from.getTime()) / msPerDay);
}

function collectDocuments(
  entityType: ExpiryEntityType,
  entity: Record<string, unknown> & { id: string; organizationId: string },
  entityLabel: string,
  driverPhone: string | null,
): TrackedDocument[] {
  return EXPIRY_FIELDS[entityType].flatMap(({ field, label }) => {
    const value = entity[field];
    if (!(value instanceof Date)) return [];
    return [
      {
        organizationId: entity.organizationId,
        entityType,
        entityId: entity.id,
        entityLabel,
        field,
        documentLabel: label,
        expiryDate: value,
        driverPhone,
      },
    ];
  });
}

async function sendWhatsApp(organizationId: string, phoneNumber: string, message: string) {
  const response = await fetch(`${AGENT_URL}/whatsapp/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organizationId, phoneNumber, message }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(error.message || `WhatsApp send failed (${response.status})`);
  }
}

export async function runDocumentExpiryReminders(now: Date = new Date()): Promise<ExpiryRunResult> {
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const [trucks, trailers, drivers, reminderRows, sentToday, recentReminders] = await Promise.all([
    prisma.truck.findMany({
      where: {
        status: { not: "decommissioned" },
        OR: EXPIRY_FIELDS.truck.map(({ field }) => ({ [field]: { not: null } })),
      },
    }),
    prisma.trailer.findMany({
      where: {
        status: { not: "decommissioned" },
        OR: EXPIRY_FIELDS.trailer.map(({ field }) => ({ [field]: { not: null } })),
      },
    }),
    prisma.driver.findMany({
      where: {
        status: { not: "terminated" },
        OR: EXPIRY_FIELDS.driver.map(({ field }) => ({ [field]: { not: null } })),
      },
    }),
    prisma.expiryReminder.findMany({
      select: { entityType: true, entityId: true, field: true, daysBefore: true },
    }),
    prisma.notification.findMany({
      where: { type: "document_expiry", createdAt: { gte: todayStart } },
      select: { metadata: true },
    }),
    // Every reminder of the last year, newest first, so each document can be
    // asked when it was last mentioned. That is what distinguishes "already
    // handled, wait for the next scheduled day" from "nobody has ever been
    // told about this one".
    prisma.notification.findMany({
      where: {
        type: "document_expiry",
        createdAt: { gte: new Date(todayStart.getTime() - 366 * 24 * 60 * 60 * 1000) },
      },
      select: { metadata: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const configuredDays = new Map<string, number[]>();
  for (const row of reminderRows) {
    const key = `${row.entityType}:${row.entityId}:${row.field}`;
    configuredDays.set(key, [...(configuredDays.get(key) ?? []), row.daysBefore]);
  }

  const alreadySentToday = new Set(
    sentToday.map((n) => {
      const m = n.metadata as
        | { entityId?: string; documentType?: string; daysUntil?: number }
        | null;
      return `${m?.entityId}:${m?.documentType}:${m?.daysUntil}`;
    }),
  );

  // When each document was last reminded about, in days. Newest row wins
  // because the query is ordered.
  const lastRemindedDaysAgo = new Map<string, number>();
  for (const row of recentReminders) {
    const m = row.metadata as { entityId?: string; documentType?: string } | null;
    if (!m?.entityId || !m?.documentType) continue;
    const key = `${m.entityId}:${m.documentType}`;
    if (lastRemindedDaysAgo.has(key)) continue;
    lastRemindedDaysAgo.set(
      key,
      Math.floor((todayStart.getTime() - row.createdAt.getTime()) / (1000 * 60 * 60 * 24)),
    );
  }

  const documents: TrackedDocument[] = [
    ...trucks.flatMap((truck) => collectDocuments("truck", truck, truck.registrationNo, null)),
    ...trailers.flatMap((trailer) =>
      collectDocuments("trailer", trailer, trailer.registrationNo, null),
    ),
    ...drivers.flatMap((driver) =>
      collectDocuments(
        "driver",
        driver,
        `${driver.firstName} ${driver.lastName}`,
        driver.whatsappNumber || driver.phone || null,
      ),
    ),
  ];

  const results: ExpiryRunResult = {
    checked: documents.length,
    notified: 0,
    caughtUp: 0,
    errors: [],
  };

  for (const doc of documents) {
    const days = daysUntil(doc.expiryDate, todayStart);
    const custom = configuredDays.get(`${doc.entityType}:${doc.entityId}:${doc.field}`) ?? [];

    // Either today is one of this document's scheduled days, or it is
    // outstanding and nobody has ever been told — the state every expired
    // document in the fleet was in while nothing ran this job.
    const onSchedule = shouldSendExpiryReminder(days, custom);
    const neverReported =
      !onSchedule &&
      isUnreportedExpiry(
        days,
        custom,
        lastRemindedDaysAgo.get(`${doc.entityId}:${doc.field}`) ?? null,
      );
    if (!onSchedule && !neverReported) continue;

    const key = `${doc.entityId}:${doc.field}:${days}`;
    if (alreadySentToday.has(key)) continue;
    // Within one run, two documents cannot produce the same key — but a
    // second call on the same day must not either, so the key is held here
    // as well as read from the log above.
    alreadySentToday.add(key);

    const isOverdue = days < 0;
    // Said out loud on a catch-up, because the honest answer to "why am I
    // only hearing about this now?" is that nothing was sending these.
    const lateNote = neverReported
      ? isOverdue
        ? "\n\n_This document had lapsed without a reminder going out. You are being told now._"
        : "\n\n_No reminder had gone out for this one yet._"
      : "";
    const headline = isOverdue
      ? `*${doc.documentLabel} EXPIRED* (${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ago)`
      : days === 0
        ? `*${doc.documentLabel} expires TODAY*`
        : `*${doc.documentLabel} expires in ${days} day${days === 1 ? "" : "s"}*`;

    const message = `📋 ${headline}

${ENTITY_LABELS[doc.entityType]}: *${doc.entityLabel}*
📅 Expiry date: ${format(doc.expiryDate, "PPP")}

${isOverdue ? "Please renew this as soon as possible." : "Please arrange renewal ahead of the expiry date."}${lateNote}`;

    // The bell, web push and the office's email copy — through the same
    // function every other notification in the app goes through, so the
    // category can be turned off in Settings like any other. An expired
    // document is tier 1; one coming up is tier 2.
    const plain = isOverdue
      ? `${doc.documentLabel} for ${doc.entityLabel} expired ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ago (${format(doc.expiryDate, "PPP")}).`
      : days === 0
        ? `${doc.documentLabel} for ${doc.entityLabel} expires today (${format(doc.expiryDate, "PPP")}).`
        : `${doc.documentLabel} for ${doc.entityLabel} expires in ${days} day${days === 1 ? "" : "s"} (${format(doc.expiryDate, "PPP")}).`;

    await notifyByTierKey({
      key: days <= 0 ? "document_expired" : "document_expiry_advance",
      organizationId: doc.organizationId,
      title: isOverdue
        ? `${doc.documentLabel} expired — ${doc.entityLabel}`
        : `${doc.documentLabel} expiring — ${doc.entityLabel}`,
      message: plain,
      link: ENTITY_LINKS[doc.entityType](doc.entityId),
      metadata: {
        entityType: doc.entityType,
        entityId: doc.entityId,
        entityLabel: doc.entityLabel,
        documentType: doc.field,
        daysUntil: days,
        caughtUp: neverReported,
      },
    });

    const recipients = new Set<string>();
    if (ADMIN_WHATSAPP_NUMBER) recipients.add(ADMIN_WHATSAPP_NUMBER);
    if (doc.entityType === "driver" && doc.driverPhone) recipients.add(doc.driverPhone);

    let sentToAny = false;
    for (const phone of recipients) {
      try {
        await sendWhatsApp(doc.organizationId, phone, message);
        sentToAny = true;
      } catch (err) {
        results.errors.push(
          `${doc.entityLabel} / ${doc.documentLabel}: ${err instanceof Error ? err.message : "Unknown error"}`,
        );
      }
    }

    // Logged once per document per day even when it went to several numbers,
    // so the idempotency key above stays correct on a re-run. `status` is
    // about WhatsApp alone; the bell entry above has already been written
    // either way, which is the point of this change.
    await prisma.notification.create({
      data: {
        type: "document_expiry",
        // Scoped, so a reset takes it with everything else. It was left null
        // here, which quietly made these rows survive one.
        organizationId: doc.organizationId,
        recipientPhone: [...recipients].join(",") || "none-configured",
        message,
        status: sentToAny ? "sent" : recipients.size === 0 ? "in_app_only" : "failed",
        sentAt: sentToAny ? now : null,
        metadata: {
          entityType: doc.entityType,
          entityId: doc.entityId,
          entityLabel: doc.entityLabel,
          documentType: doc.field,
          daysUntil: days,
          caughtUp: neverReported,
        },
      },
    });

    // Counted as notified because somebody was told: the bell always, and
    // WhatsApp when there is a number for it. It used to count only WhatsApp,
    // so a run that notified every admin in the building reported zero.
    results.notified++;
    if (neverReported) results.caughtUp++;
  }

  return results;
}
