-- One day's run of one scheduled job.
--
-- The daily jobs — document expiry reminders, invoice reminders, the
-- maintenance digest — were written to be called by an external scheduler,
-- and nothing ever called them on this deployment: no cron task was ever set
-- up on Coolify, so no document expiry reminder had ever been sent. The app
-- runs them itself now, and this is how it knows what has already run today.
--
-- The unique index is the claim: whichever replica manages to insert the row
-- for (job, day) does the work, and the one that gets a unique violation
-- stands down. That is what stops two containers sending the same reminder.

CREATE TABLE "scheduled_job_run" (
    "id" TEXT NOT NULL,
    "job" TEXT NOT NULL,
    "ranOn" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "ok" BOOLEAN,
    "detail" TEXT,

    CONSTRAINT "scheduled_job_run_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "scheduled_job_run_job_ranOn_key" ON "scheduled_job_run"("job", "ranOn");
CREATE INDEX "scheduled_job_run_job_startedAt_idx" ON "scheduled_job_run"("job", "startedAt");
