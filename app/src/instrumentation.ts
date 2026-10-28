/**
 * Runs once per server process, before anything serves a request.
 *
 * Next calls `register()` here on startup (`instrumentation.ts` is a framework
 * convention, not something this app wires up). It exists for one reason: the
 * daily jobs — document expiry reminders, invoice reminders, the maintenance
 * digest — were written for an external scheduler that nobody ever set up, so
 * none of them had run even once on this deployment. See
 * `src/lib/jobs/scheduler.ts`.
 *
 * Deliberately quiet about everything else. This is not a place to warm
 * caches or open connections: it runs in both the `nodejs` and `edge`
 * runtimes, and anything heavier belongs where it is used.
 */

export async function register() {
  // The edge runtime has no Prisma and no timers worth the name. The jobs
  // are a Node-only concern.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { startScheduler } = await import("@/lib/jobs/scheduler");
  startScheduler();
}
