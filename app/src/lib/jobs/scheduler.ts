import "server-only";

/**
 * The app's own daily scheduler.
 *
 * WHY THIS EXISTS
 *
 * Three jobs were written to be called "once daily by an external scheduler":
 * document expiry reminders, invoice reminders and the maintenance digest.
 * Nothing ever called them. The services run on Coolify, no cron task was
 * ever set up, and there is no way to reach a shell against the production
 * database — so for the whole life of this deployment no document expiry
 * reminder had been sent to anybody, which is exactly what the client
 * reported on 28 Oct.
 *
 * The same reasoning as `prisma/run-backfills.mjs`: if container start and
 * the running process are the only things we control, the work belongs there.
 *
 * HOW IT KEEPS ITSELF HONEST
 *
 * - **One run per job per day.** `ScheduledJobRun` has a unique index on
 *   (job, day); inserting that row is the claim. Two replicas race, one wins,
 *   the loser gets a unique violation and stands down. A restarted container
 *   finds the row already there and does not re-send.
 * - **The day is Harare's, not UTC.** The business works to CAT and a job
 *   that rolled over at 2am local would send "today's" reminders twice on one
 *   working day.
 * - **It checks often, not at a fixed hour.** Every 15 minutes it asks
 *   whether today's run has happened. A container started at any hour
 *   catches up within the quarter hour, and nothing is missed because the
 *   machine happened to be down at 06:00.
 * - **A job that throws is recorded and does not stop the others**, and
 *   nothing here can take down the server: the loop lives beside it, not in
 *   front of it.
 */

import { prisma } from "@/lib/prisma";
import { runDocumentExpiryReminders } from "@/lib/jobs/document-expiry";

/** Zimbabwe is UTC+2 all year — no daylight saving to track. */
const HARARE_OFFSET_MS = 2 * 60 * 60 * 1000;

/** How often to ask whether today's run has happened. */
const TICK_MS = 15 * 60 * 1000;

/**
 * Which Harare day it is, as a date-only marker at midnight UTC.
 *
 * Not the instant Harare midnight happened — that would be 22:00 the previous
 * day in UTC, so a row claimed for the 28th would read "2026-10-27" to
 * anybody looking at the table, which is a trap for whoever reads the log
 * next. The marker carries the date the business would call it.
 */
export function harareDay(now: Date = new Date()): Date {
  const harare = new Date(now.getTime() + HARARE_OFFSET_MS);
  return new Date(Date.UTC(harare.getUTCFullYear(), harare.getUTCMonth(), harare.getUTCDate()));
}

interface DailyJob {
  name: string;
  run: () => Promise<string>;
}

/**
 * The jobs, in the order they run.
 *
 * Expiry reminders first: they are the ones somebody is waiting on. The other
 * two reach the app over HTTP because their logic still lives in the route —
 * worth moving one day, not worth blocking this on.
 */
const JOBS: DailyJob[] = [
  {
    name: "document-expiry",
    run: async () => {
      const result = await runDocumentExpiryReminders();
      return `${result.checked} document(s) checked, ${result.notified} notified (${result.caughtUp} caught up)${
        result.errors.length ? `, ${result.errors.length} WhatsApp error(s)` : ""
      }`;
    },
  },
  {
    name: "invoice-reminders",
    run: async () => {
      const { GET } = await import("@/app/api/cron/invoice-reminders/route");
      const response = await GET(authorizedRequest("invoice-reminders") as never);
      return summarise(await response.json());
    },
  },
  {
    name: "maintenance-digest",
    run: async () => {
      const { GET } = await import("@/app/api/cron/maintenance-digest/route");
      const response = await GET(authorizedRequest("maintenance-digest") as never);
      return summarise(await response.json());
    },
  },
];

/**
 * A request those routes will accept.
 *
 * They guard on `CRON_SECRET`, which is the right thing for a public URL and
 * beside the point for a call that never leaves the process — so the secret
 * is presented rather than the guard weakened.
 */
function authorizedRequest(job: string): Request {
  const secret = process.env.CRON_SECRET;
  return new Request(`http://localhost/api/cron/${job}`, {
    headers: secret ? { authorization: `Bearer ${secret}` } : undefined,
  });
}

function summarise(body: unknown): string {
  if (body && typeof body === "object" && "results" in body) {
    return JSON.stringify((body as { results: unknown }).results);
  }
  return JSON.stringify(body).slice(0, 200);
}

/** Claims today's run, returning false when somebody else already has it. */
async function claim(job: string, day: Date): Promise<string | null> {
  try {
    const row = await prisma.scheduledJobRun.create({
      data: { job, ranOn: day },
      select: { id: true },
    });
    return row.id;
  } catch {
    // The unique index did its work: another replica, or an earlier life of
    // this one, has today.
    return null;
  }
}

async function runOnce(now: Date = new Date()): Promise<void> {
  const day = harareDay(now);

  for (const job of JOBS) {
    const claimId = await claim(job.name, day);
    if (!claimId) continue;

    const startedAt = Date.now();
    try {
      const detail = await job.run();
      await prisma.scheduledJobRun.update({
        where: { id: claimId },
        data: { finishedAt: new Date(), ok: true, detail },
      });
      console.log(
        `[scheduler] ${job.name}: ${detail} (${Math.round((Date.now() - startedAt) / 1000)}s)`,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await prisma.scheduledJobRun
        .update({
          where: { id: claimId },
          data: { finishedAt: new Date(), ok: false, detail: detail.slice(0, 500) },
        })
        .catch(() => {});
      // Loud, and not fatal: the next job still runs and so does the server.
      console.error(`[scheduler] ${job.name} FAILED: ${detail}`);
    }
  }
}

let started = false;

/**
 * Starts the loop. Called once per server process from
 * `src/instrumentation.ts`; safe to call twice.
 *
 * DISABLE_SCHEDULER=true turns it off — for a second container that should
 * not be doing this work, or to stop a misbehaving job without a rollback.
 */
export function startScheduler(): void {
  if (started) return;
  if (process.env.DISABLE_SCHEDULER === "true") {
    console.log("[scheduler] DISABLE_SCHEDULER=true — not starting.");
    return;
  }
  started = true;

  // A short delay so the first tick does not compete with everything else a
  // container does on boot.
  setTimeout(() => {
    void runOnce().catch((error) => console.error("[scheduler] first run failed:", error));
  }, 30_000);

  const timer = setInterval(() => {
    void runOnce().catch((error) => console.error("[scheduler] tick failed:", error));
  }, TICK_MS);

  // Node keeps the process alive for an interval; this one should never be
  // the reason it stays up.
  timer.unref?.();

  console.log(`[scheduler] started — checking every ${TICK_MS / 60_000} minutes.`);
}

/** Exposed for the checks: one pass, no timers. */
export const __runOnceForTests = runOnce;
