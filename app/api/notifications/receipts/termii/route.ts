import { NextResponse } from "next/server";

import { applyDeliveryReceipt } from "@/lib/notifications";
import { normalizeStatus } from "@/lib/notifications/receipts";
import { verifyInboundWebhook } from "@/lib/webhooks/inbound";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Termii delivery-receipt webhook (issue #803). Verified by `verifyInboundWebhook` (issue #1029). */
export async function POST(request: Request) {
  const verdict = await verifyInboundWebhook("termii", request);
  if (verdict.status === "rejected") {
    return NextResponse.json({ error: verdict.reason }, { status: verdict.httpStatus });
  }
  // A replayed receipt must not change state; 200 stops the provider retrying.
  if (verdict.status === "duplicate") return NextResponse.json({ duplicate: true });

  let body: Record<string, unknown>;
  try {
    body = JSON.parse(verdict.raw) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const messageId = String(body.message_id ?? body.messageId ?? "");
  const state = normalizeStatus("termii", String(body.status ?? ""));
  if (!messageId || !state) {
    return NextResponse.json({ error: "unrecognized_receipt" }, { status: 422 });
  }
  try {
    const stored = await applyDeliveryReceipt("termii", messageId, state);
    // 200 even for unknown ids so the provider does not retry forever.
    return NextResponse.json({ state: stored ?? "unknown" });
  } catch (error) {
    await verdict.release();
    throw error;
  }
}
