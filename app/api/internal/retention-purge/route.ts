import { NextResponse } from "next/server";

import { serverEnv } from "@/lib/env-server";
import { JobLeaseHeldError } from "@/lib/jobs/lease";
import { runRetentionPurge } from "@/lib/jobs/retention-purge";
import { logError } from "@/lib/logging/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Issue #1045: trigger for the generic retention purge (lib/jobs/retention-purge.ts),
 * which enforces the `purge_job` rules in compliance/retention.yaml. Scheduled
 * daily via lib/ops/schedules.json. The job holds its own lease, so an
 * overlapping invocation is answered with 409 instead of running twice.
 */
export async function POST(request: Request) {
  const cronSecret = serverEnv.PURGE_LIMITS_CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json(
      { error: "Retention purge cron secret is not configured" },
      { status: 503 },
    );
  }
  if (request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const tables = await runRetentionPurge();
    return NextResponse.json({ tables });
  } catch (error) {
    if (error instanceof JobLeaseHeldError) {
      return NextResponse.json({ skipped: "lease_held" }, { status: 409 });
    }
    logError("retention_purge_failed", error);
    return NextResponse.json(
      { error: "Retention purge failed" },
      { status: 500 },
    );
  }
}
