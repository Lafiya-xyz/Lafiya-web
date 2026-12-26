import { NextResponse } from "next/server";

import { recordEmailEvent } from "@/lib/notifications";
import { classifyEmailEvent } from "@/lib/notifications/suppression";
import { verifyInboundWebhook } from "@/lib/webhooks/inbound";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Email provider bounce / complaint webhook (issue #802). Verified by
 * `verifyInboundWebhook` (EMAIL_WEBHOOK_SECRET, issue #1029). Rejections are
 * logged without payload content (addresses are PII).
 */
export async function POST(request: Request) {
  const verdict = await verifyInboundWebhook("email", request);
  if (verdict.status === "rejected") {
    return NextResponse.json({ error: verdict.reason }, { status: verdict.httpStatus });
  }
  // A replayed batch changes no state; 200 stops the provider retrying.
  if (verdict.status === "duplicate") return NextResponse.json({ processed: 0, duplicate: true });

  let payload: unknown;
  try {
    payload = JSON.parse(verdict.raw);
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  try {
    const events = (Array.isArray(payload) ? payload : [payload]) as Record<string, unknown>[];
    let processed = 0;
    for (const raw of events) {
      const event = raw && typeof raw === "object" ? classifyEmailEvent(raw) : null;
      if (!event) continue;
      await recordEmailEvent(event);
      processed++;
    }
    return NextResponse.json({ processed });
  } catch (error) {
    // Let the provider's retry through instead of dropping it as a duplicate.
    await verdict.release();
    throw error;
  }
}
