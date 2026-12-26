import { NextResponse } from "next/server";

import { applyDeliveryReceipt } from "@/lib/notifications";
import { normalizeStatus } from "@/lib/notifications/receipts";
import { verifyInboundWebhook } from "@/lib/webhooks/inbound";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Twilio status-callback webhook (issue #803). Verified by `verifyInboundWebhook`
 * (issue #1029), which signs TWILIO_STATUS_CALLBACK_URL (the public URL Twilio
 * was given) rather than request.url, which may be internal behind a proxy.
 */
export async function POST(request: Request) {
  const verdict = await verifyInboundWebhook("twilio", request);
  if (verdict.status === "rejected") {
    return NextResponse.json({ error: verdict.reason }, { status: verdict.httpStatus });
  }
  // A replayed receipt must not change state; 200 stops the provider retrying.
  if (verdict.status === "duplicate") return NextResponse.json({ duplicate: true });

  const params = Object.fromEntries(new URLSearchParams(verdict.raw));
  const messageId = params.MessageSid ?? params.SmsSid;
  const state = normalizeStatus("twilio", params.MessageStatus ?? params.SmsStatus ?? "");
  if (!messageId || !state) {
    return NextResponse.json({ error: "unrecognized_receipt" }, { status: 422 });
  }
  try {
    const stored = await applyDeliveryReceipt("twilio", messageId, state);
    return NextResponse.json({ state: stored ?? "unknown" });
  } catch (error) {
    await verdict.release();
    throw error;
  }
}
