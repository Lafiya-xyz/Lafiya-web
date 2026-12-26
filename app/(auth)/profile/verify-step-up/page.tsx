import type { Metadata } from "next";

import { sanitizeReturnPath } from "@/lib/url/safe-redirect";
import { VerifyStepUpClient } from "./verify-step-up-client";

export const metadata: Metadata = {
  title: "Verify it's you · Lafiya",
};

/**
 * Only ever reached via a same-origin redirect from a route we control
 * (see app/(auth)/profile/export/route.ts), but `next` is still untrusted
 * user input from the query string. Issue #1028: delegate to the shared
 * allowlisted sanitizer. The old prefix check accepted `/\evil.example`,
 * which browsers treat as a protocol-relative redirect.
 */
export function sanitizeNext(rawNext: string | undefined): string {
  return sanitizeReturnPath(rawNext);
}

export default async function VerifyStepUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const { next } = await searchParams;

  return <VerifyStepUpClient next={sanitizeNext(next)} />;
}
