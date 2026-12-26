/**
 * Secret-scanning partner endpoint. Scanners (e.g. GitHub's secret scanning
 * partner program) POST a JSON array of `{ token, type, url, source }` signed
 * with `Github-Public-Key-Identifier` / `Github-Public-Key-Signature`. Each
 * matching partner key is revoked, and the response labels every token.
 */

import { NextRequest, NextResponse } from "next/server";

import {
  MAX_REPORT_BODY_BYTES,
  parseLeakReports,
  processLeakReports,
  verifySecretScanningRequest,
} from "@/lib/security/secret-scanning";
import { logWarn } from "@/lib/logging/logger";

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_REPORT_BODY_BYTES) {
    return NextResponse.json({ error: "payload too large" }, { status: 413 });
  }

  const verified = await verifySecretScanningRequest(rawBody, {
    keyId: request.headers.get("github-public-key-identifier"),
    signature: request.headers.get("github-public-key-signature"),
  });
  if (!verified) {
    logWarn("secret-scanning: report rejected, signature invalid");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const reports = parseLeakReports(parsed);
  if (!reports) {
    return NextResponse.json({ error: "expected an array of { token }" }, { status: 400 });
  }

  // Errors propagate as 500 so the scanner retries the batch; revocation is idempotent.
  const labels = await processLeakReports(reports);
  return NextResponse.json(labels);
}
