/**
 * Issue #1046: erasure notices addressed to the calling partner.
 * GET /api/partner/erasure-notices
 *
 * Returns the partner's most recent notices with their acknowledgement state.
 * Each notice carries only the pairwise subject id, never the raw user id.
 */

import { NextRequest, NextResponse } from "next/server";

import { listErasureNotices } from "@/lib/privacy/erasure";
import { createAdminClient } from "@/lib/supabase/admin";
import { authenticatePartnerKey } from "@/lib/security/partner-keys";

export async function GET(request: NextRequest) {
  const key = await authenticatePartnerKey(request);
  if (!key) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const admin = createAdminClient({ purpose: "partner-erasure-notices" });
  const notices = await listErasureNotices(admin, key.partnerId);
  return NextResponse.json({ notices });
}
