/**
 * Cron Job: Truck, Trailer & Driver Document Expiry Reminders
 *
 * GET /api/cron/document-expiry-reminders
 *
 * The work itself lives in `@/lib/jobs/document-expiry` so that the app's own
 * scheduler (src/lib/jobs/scheduler.ts, started by src/instrumentation.ts)
 * can run it without going through HTTP. This route stays as the way an
 * external scheduler — or a person with curl — can trigger it on demand.
 *
 * Tracks every expiry field in EXPIRY_FIELDS (@/lib/expiry-reminders).
 * Advance reminders use the days configured for that specific entity and
 * document (the bell popover on the truck/trailer/driver forms), falling back
 * to DEFAULT_REMINDER_DAYS when none are set. The expiry day itself and every
 * 7 days after lapsing always send, until the date on the record is renewed.
 *
 * Every reminder goes to the dashboard's notification bell and to web push
 * for the admins and supervisors subscribed to it, plus WhatsApp when a
 * number is configured — see the header of the job module for why that order
 * matters.
 */

import { NextRequest, NextResponse } from "next/server";
import { runDocumentExpiryReminders } from "@/lib/jobs/document-expiry";

const CRON_SECRET = process.env.CRON_SECRET;

export async function GET(request: NextRequest) {
  try {
    const authHeader = request.headers.get("authorization");
    if (CRON_SECRET && authHeader !== `Bearer ${CRON_SECRET}`) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const now = new Date();
    const results = await runDocumentExpiryReminders(now);

    return NextResponse.json({ success: true, results, timestamp: now.toISOString() });
  } catch (error) {
    console.error("Cron document expiry reminders error:", error);
    return NextResponse.json(
      {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to process document expiry reminders",
      },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}
