/**
 * Issue #1046: partner acknowledgement of an erasure notice.
 * POST /api/partner/erasure-notices/<id>/ack
 * body: { "status": "erased" | "retained" }
 *
 * Idempotent: repeating the acknowledgement returns the stored result. A
 * different status for an already-acknowledged notice is rejected with 409, so
 * the first answer stays the evidence on record.
 */

import { NextRequest, NextResponse } from "next/server";

import { acknowledgeErasureNotice, type ErasureAckStatus } from "@/lib/privacy/erasure";
import { authenticatePartnerKey } from "@/lib/security/partner-keys";
import { createAdminClient } from "@/lib/supabase/admin";

const STATUSES: readonly ErasureAckStatus[] = ["erased", "retained"];

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const key = await authenticatePartnerKey(request);
  if (!key) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const status = body?.status as ErasureAckStatus | undefined;
  if (!status || !STATUSES.includes(status)) {
    return NextResponse.json({ error: "status must be erased or retained" }, { status: 400 });
  }

  const { id } = await context.params;
  const admin = createAdminClient({ purpose: "partner-erasure-ack" });
  const result = await acknowledgeErasureNotice({
    admin,
    partnerId: key.partnerId,
    noticeId: id,
    status,
    now: new Date(),
  });

  switch (result.outcome) {
    case "not_found":
      return NextResponse.json({ error: "notice not found" }, { status: 404 });
    case "conflict":
      return NextResponse.json(
        { error: "notice already acknowledged with a different status", notice: result.notice },
        { status: 409 },
      );
    case "acknowledged":
      return NextResponse.json({ notice: result.notice }, { status: 201 });
    case "already_acknowledged":
      return NextResponse.json({ notice: result.notice }, { status: 200 });
  }
}
