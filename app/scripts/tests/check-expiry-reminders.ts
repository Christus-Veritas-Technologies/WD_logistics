/**
 * Does an expiring document actually reach anybody?
 *
 * The client's report on 28 Oct was that no reminder had ever arrived for any
 * document — "not even as system notifications". Three faults, each enough on
 * its own, and this check holds all three shut:
 *
 * 1. Reminders went out on WhatsApp only, to an env var that is empty by
 *    default, so for trucks and trailers they went nowhere at all and the
 *    dashboard bell was never written to.
 * 2. Nothing called the job. See `src/lib/jobs/scheduler.ts`.
 * 3. The schedule fires on exact days — 30, 14, 7, 3, 1, the expiry day, then
 *    weekly — so the first time it ever runs, every document that fell due
 *    while nothing was running matches no day and stays silent. A licence
 *    that lapsed three days ago would never have been mentioned.
 *
 * Runs against the real dev database as its own organisation with its own
 * admin and supervisor, and removes everything it made.
 *
 * Usage: bun --preload ./scripts/_stub-server-only.ts scripts/tests/check-expiry-reminders.ts
 */

import "dotenv/config";
import { prisma } from "@/lib/prisma";
import { runDocumentExpiryReminders } from "@/lib/jobs/document-expiry";
import {
  isUnreportedExpiry,
  reminderWindowDays,
  shouldSendExpiryReminder,
} from "@/lib/expiry-reminders";
import { harareDay } from "@/lib/jobs/scheduler";

const RUN = Date.now().toString(36);
let passed = 0;
const failures: string[] = [];

function check(condition: unknown, message: string, note = "") {
  if (condition) {
    passed++;
    console.log(`  ok   ${message}${note ? ` — ${note}` : ""}`);
  } else {
    failures.push(message);
    console.log(` FAIL  ${message}${note ? ` — ${note}` : ""}`);
  }
}

const midnight = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};
const inDays = (n: number) => new Date(midnight().getTime() + n * 24 * 60 * 60 * 1000);

console.log(`\n=== Document expiry reminders (${RUN}) ===\n`);

console.log("-- the catch-up rule (pure) --");
check(reminderWindowDays([]) === 30, "the default window is 30 days");
check(reminderWindowDays([45, 9]) === 45, "a custom schedule sets its own window");
check(
  !shouldSendExpiryReminder(-3, []) && isUnreportedExpiry(-3, [], null),
  "a licence that lapsed 3 days ago is on no schedule, and is caught up",
);
check(
  !shouldSendExpiryReminder(20, []) && isUnreportedExpiry(20, [], null),
  "20 days out matches no scheduled day, and is caught up",
);
check(
  !isUnreportedExpiry(20, [], 2),
  "but not when it was already mentioned two days ago",
);
check(
  isUnreportedExpiry(20, [], 40),
  "and again once the whole window has passed with nothing said",
);
check(!isUnreportedExpiry(200, [], null), "a document 200 days out is not outstanding yet");

// ---------------------------------------------------------------- fixtures
const organization = await prisma.organization.create({
  data: { name: `Expiry Org ${RUN}`, slug: `expiry-org-${RUN}` },
});
const adminUser = await prisma.user.create({
  data: { name: `Expiry Admin ${RUN}`, email: `expiry-admin-${RUN}@example.test`, emailVerified: true },
});
const supervisorUser = await prisma.user.create({
  data: {
    name: `Expiry Supervisor ${RUN}`,
    email: `expiry-sup-${RUN}@example.test`,
    emailVerified: true,
  },
});
await prisma.member.createMany({
  data: [
    { organizationId: organization.id, userId: adminUser.id, role: "admin" },
    { organizationId: organization.id, userId: supervisorUser.id, role: "supervisor" },
  ],
});

try {
  // A licence that lapsed three days ago: no schedule covers day -3.
  const lapsed = await prisma.truck.create({
    data: {
      organizationId: organization.id,
      registrationNo: `LAPSED-${RUN}`,
      make: "Expiry",
      model: "Lapsed",
      year: 2020,
      vehicleLicenseExpiration: inDays(-3),
    },
  });
  // And one twenty days out, which is between two scheduled days.
  const soon = await prisma.truck.create({
    data: {
      organizationId: organization.id,
      registrationNo: `SOON-${RUN}`,
      make: "Expiry",
      model: "Soon",
      year: 2021,
      certificateOfFitnessExpiration: inDays(20),
    },
  });
  // A document far out, which must stay quiet.
  const quiet = await prisma.truck.create({
    data: {
      organizationId: organization.id,
      registrationNo: `QUIET-${RUN}`,
      make: "Expiry",
      model: "Quiet",
      year: 2022,
      vehicleLicenseExpiration: inDays(200),
    },
  });

  console.log("\n-- the first run after the fix --");
  const first = await runDocumentExpiryReminders();
  check(first.caughtUp >= 2, "it catches up the documents nobody was ever told about", `${first.caughtUp} caught up`);

  const bell = await prisma.userNotification.findMany({
    where: { organizationId: organization.id },
    select: { userId: true, title: true, link: true, metadata: true },
  });
  const forLapsed = bell.filter((row) => row.title.includes(`LAPSED-${RUN}`));
  const forSoon = bell.filter((row) => row.title.includes(`SOON-${RUN}`));
  const forQuiet = bell.filter((row) => row.title.includes(`QUIET-${RUN}`));

  check(forLapsed.length > 0, "the lapsed licence reaches the notification bell", `${forLapsed.length} row(s)`);
  check(forSoon.length > 0, "so does the one twenty days out", `${forSoon.length} row(s)`);
  check(forQuiet.length === 0, "a document 200 days out says nothing yet");

  const admins = new Set(forLapsed.map((row) => row.userId));
  check(
    admins.has(adminUser.id) && admins.has(supervisorUser.id),
    "both the admin and the supervisor are told",
  );
  check(
    forLapsed.every((row) => row.link === `/fleet/trucks/${lapsed.id}`),
    "and the entry links to the record that needs renewing",
  );

  // The WhatsApp log still gets its row, marked for what actually happened.
  const logged = await prisma.notification.findMany({
    where: { organizationId: organization.id, type: "document_expiry" },
    select: { status: true, recipientPhone: true, metadata: true },
  });
  check(logged.length >= 2, "each one is logged", `${logged.length} row(s)`);
  check(
    logged.every((row) => row.status === "in_app_only" || row.status === "sent"),
    "and a run with no WhatsApp number is not recorded as a failure",
    logged.map((r) => r.status).join(", "),
  );

  console.log("\n-- the second run, same day --");
  const second = await runDocumentExpiryReminders();
  const bellAfter = await prisma.userNotification.count({
    where: { organizationId: organization.id },
  });
  check(second.notified === 0, "sends nothing again", `${second.notified} notified`);
  check(bellAfter === bell.length, "and the bell does not fill up", `${bellAfter} row(s)`);

  console.log("\n-- a document already handled --");
  // Pretend the lapsed licence was reported yesterday: it is then neither on
  // a scheduled day nor unreported, so today should pass it over.
  await prisma.userNotification.deleteMany({ where: { organizationId: organization.id } });
  await prisma.notification.updateMany({
    where: { organizationId: organization.id, type: "document_expiry" },
    data: { createdAt: new Date(midnight().getTime() - 24 * 60 * 60 * 1000) },
  });
  const third = await runDocumentExpiryReminders();
  check(
    third.notified === 0,
    "one mentioned yesterday waits for its next scheduled day",
    `${third.notified} notified`,
  );

  console.log("\n-- the scheduler's once-a-day claim --");
  // The claim is tested on its own rather than by running the scheduler: a
  // real pass would also fire invoice reminders and the maintenance digest
  // against this database, marking real invoices as chased. The expiry job
  // itself is covered above; what matters here is that a day can only be
  // claimed once.
  const today = harareDay();
  const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
  const jobName = `check-claim-${RUN}`;

  const firstClaim = await prisma.scheduledJobRun.create({
    data: { job: jobName, ranOn: today, finishedAt: new Date(), ok: true, detail: "first" },
    select: { id: true },
  });
  let secondClaimFailed = false;
  try {
    await prisma.scheduledJobRun.create({ data: { job: jobName, ranOn: today } });
  } catch {
    secondClaimFailed = true;
  }
  check(secondClaimFailed, "a second replica cannot claim a day another already has");

  const otherDay = await prisma.scheduledJobRun.create({
    data: { job: jobName, ranOn: yesterday },
    select: { id: true },
  });
  check(Boolean(otherDay.id), "but yesterday is its own claim, so tomorrow runs again");

  check(
    harareDay(new Date("2026-10-28T00:30:00Z")).toISOString() ===
      harareDay(new Date("2026-10-28T21:30:00Z")).toISOString(),
    "the day is Harare's, so 02:30 and 23:30 local are the same working day",
  );
  check(
    harareDay(new Date("2026-10-27T22:30:00Z")).toISOString() !==
      harareDay(new Date("2026-10-27T21:30:00Z")).toISOString(),
    "and it rolls over at local midnight, not UTC midnight",
  );

  await prisma.scheduledJobRun.deleteMany({ where: { job: jobName } });
  void firstClaim;
  void soon;
  void quiet;
} finally {
  await prisma.userNotification.deleteMany({ where: { organizationId: organization.id } });
  await prisma.notification.deleteMany({ where: { organizationId: organization.id } });
  await prisma.expiryReminder.deleteMany({ where: { organizationId: organization.id } });
  await prisma.truck.deleteMany({ where: { organizationId: organization.id } });
  await prisma.member.deleteMany({ where: { organizationId: organization.id } });
  await prisma.organization.delete({ where: { id: organization.id } });
  await prisma.user.deleteMany({ where: { id: { in: [adminUser.id, supervisorUser.id] } } });
  await prisma.$disconnect();
}

console.log(
  `\n${passed} passed${failures.length ? `, ${failures.length} failed` : ""}. ` +
    (failures.length ? "" : "An expiring document reaches somebody."),
);
if (failures.length) process.exit(1);
