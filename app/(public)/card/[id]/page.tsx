import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cookies } from "next/headers";
import { after } from "next/server";

import { withholdPinGatedFields } from "@/lib/emergency/card-pin";
import { getLegacyPinGatedFields } from "@/lib/emergency/card-pin-gate";
import { logError } from "@/lib/logging/logger";
import { observeRecordFreshness } from "@/lib/observability/freshness";
import { isAttestationTrustDegraded } from "@/lib/stellar/verification-indexer/trust-state";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { Singleflight } from "@/lib/singleflight";
import { getAvatarSignedUrl } from "@/lib/storage/avatar";
import { EmergencyCardContent } from "./card-content";

/**
 * ROUTE: /card/[id]/payout/[txHash]
 *
 * Public, PII-free payout verification page. This is the destination of the
 * short link embedded in localized SMS payout receipts (issue #1064).
 *
 * It renders only the on-chain transaction hash, the settled USDC amount, the
 * naira equivalent with its FX timestamp, and the payout period. It must never
 * render the CHW's name, phone number, or any other identifying field.
 */
export const payoutVerificationMetadata: Metadata = {
  title: "Payout verification · Lafiya",
  robots: { index: false, follow: false },
};

const STELLAR_TX_HASH_PATTERN = /^[0-9a-f]{64}$/i;

export interface PayoutVerificationRecord {
  tx_hash: string;
  amount_usdc: string;
  amount_ngn: string;
  fx_rate_timestamp: string;
  period_start: string;
  period_end: string;
}

/**
 * Whitelist the fields rendered on the public verification page. Anything else
 * returned by the data source (e.g. CHW name, phone number) is dropped here so
 * it can never leak into the rendered markup.
 */
export function toPublicPayoutVerification(
  record: PayoutVerificationRecord,
): PayoutVerificationRecord {
  return {
    tx_hash: record.tx_hash,
    amount_usdc: record.amount_usdc,
    amount_ngn: record.amount_ngn,
    fx_rate_timestamp: record.fx_rate_timestamp,
    period_start: record.period_start,
    period_end: record.period_end,
  };
}

export function PayoutVerificationView({
  record,
}: {
  record: PayoutVerificationRecord;
}) {
  const safe = toPublicPayoutVerification(record);
  return (
    <main className="mx-auto max-w-xl px-4 py-8 sm:px-6">
      <h1 className="text-lg font-semibold text-zinc-950 dark:text-zinc-50">
        Payout verification
      </h1>
      <dl className="mt-6 space-y-4 text-sm">
        <div>
          <dt className="font-medium text-zinc-600 dark:text-zinc-400">
            Transaction
          </dt>
          <dd className="break-all font-mono text-zinc-950 dark:text-zinc-50">
            {safe.tx_hash}
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-600 dark:text-zinc-400">
            Amount (USDC)
          </dt>
          <dd className="text-zinc-950 dark:text-zinc-50">
            {safe.amount_usdc} USDC
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-600 dark:text-zinc-400">
            Naira equivalent
          </dt>
          <dd className="text-zinc-950 dark:text-zinc-50">
            ₦{safe.amount_ngn}
            <span className="ml-2 text-xs text-zinc-500">
              (FX rate as of {safe.fx_rate_timestamp})
            </span>
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-600 dark:text-zinc-400">
            Period
          </dt>
          <dd className="text-zinc-950 dark:text-zinc-50">
            {safe.period_start} – {safe.period_end}
          </dd>
        </div>
      </dl>
    </main>
  );
}

export async function loadPayoutVerification(
  txHash: string,
): Promise<PayoutVerificationRecord | null> {
  if (!STELLAR_TX_HASH_PATTERN.test(txHash)) {
    return null;
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("payout_settlements")
    .select(
      "tx_hash, amount_usdc, amount_ngn, fx_rate_timestamp, period_start, period_end",
    )
    .eq("tx_hash", txHash)
    .maybeSingle();
  if (error) {
    logError("Failed to load payout verification", new Error("PAYOUT_LOOKUP_FAILED"), {
      route: "/card/[id]/payout/[txHash]",
    });
    throw new Error("UNAVAILABLE");
  }
  return data ? toPublicPayoutVerification(data as PayoutVerificationRecord) : null;
}

export default async function PayoutVerificationPage({
  params,
}: {
  params: Promise<{ id: string; txHash: string }>;
}) {
  const { id, txHash } = await params;
  if (!UUID_PATTERN.test(id) || !STELLAR_TX_HASH_PATTERN.test(txHash)) {
    notFound();
  }
  const record = await loadPayoutVerification(txHash);
  if (!record) {
    notFound();
  }
  return <PayoutVerificationView record={record} />;
}

/**
 * ROUTE: /card/[id]
 *
 * OVERVIEW:
 * This is the patient's permanent, stable public emergency card link. It is
 * generated and owned by the patient directly, not through a capability-share
 * flow. The link itself (the card ID/UUID) acts as a bearer capability — anyone
 * with the link can view the card — but it is permanent and directly under the
 * patient's control (they can regenerate it or manage who receives it).
 *
 * KEY DIFFERENCES FROM /card/c/[token]:
 * - Link type: Permanent patient-controlled link (UUID)
 * - Generated by: Patient directly (stored in their profile)
 * - Expiry: None — remains valid indefinitely until patient revokes/regenerates
 * - Scope: No built-in time or view-count limits (policy set by patient ownership)
 * - Revocation: Patient can regenerate their card ID to invalidate all old links
 * - Authorization kind: "legacy" (historical bearer-token-like sharing)
 * - Access logging: Recorded against the card ID itself, not a capability
 *
 * VERSUS /card/c/[token] (Capability-Share Link):
 * - Link type: Time-limited, scoped, revocable capability token
 * - Generated by: Capability-share flow (patient grants to specific person/time)
 * - Expiry: Configurable by patient (can be hours, days, etc.)
 * - Scope: Can include view-count limits, access times, or other constraints
 * - Revocation: Independently revocable without affecting patient's main card
 * - Authorization kind: "capability" (explicit grant with policy)
 * - Access logging: Recorded against the capability, enabling audit trails per grant
 *
 * SECURITY PROPERTIES:
 * - The card ID acts as a secret (not indexed, never crawled, kept out of logs)
 * - This route assumes the bearer has legitimate access (no additional auth required)
 * - Offline-capable: The responder's device can use a service worker to view
 *   this card without connectivity, from the structured envelope
 *
 * Every live access is authorized/accounted for asynchronously. Offline use
 * is served exclusively from the structured service-worker envelope, never a
 * stale ISR document that could outlive a revocation or revision update.
 */
export const dynamic = "force-dynamic";

// This page is unauthenticated and reachable by anyone with the link (that's
// the point — a responder scanning a QR shouldn't need to log in), but it
// must never be indexed or crawled.
export const metadata: Metadata = {
  title: "Emergency Card · Lafiya",
  robots: { index: false, follow: false },
};

// Supabase SSR session cookies: `sb-<project-ref>-auth-token` (optionally chunked).
const SUPABASE_AUTH_COOKIE = /^sb-.+-auth-token/;

const cardLookupFlight = new Singleflight({ maxKeys: 1000, ttlMs: 5000 });

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function PublicCardPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  if (!UUID_PATTERN.test(id)) {
    notFound();
  }

  const supabase = await createClient();
  const lookupCard = () => supabase.rpc("get_emergency_card", { p_card_id: id });
  // Issue #692: a card scanned in bulk coalesces concurrent identical lookups.
  // Only anonymous viewers share a result — they all run under the same
  // `anon` authorization context — so a signed-in viewer's lookup is never
  // shared with anyone else.
  const isAnonymous = !(await cookies())
    .getAll()
    .some((cookie) => SUPABASE_AUTH_COOKIE.test(cookie.name));
  const { data, error } = isAnonymous
    ? await cardLookupFlight.do(`card:${id}`, lookupCard)
    : await lookupCard();

  if (error) {
    // Public card IDs are bearer-like capabilities: keep them out of logs,
    // traces, and error-reporting payloads.
    logError("Failed to load emergency card", new Error("CARD_LOOKUP_FAILED"), {
      route: "/card/[id]",
    });
    throw new Error("UNAVAILABLE");
  }

  if (!data || data.length === 0) {
    notFound();
  }

  // Issue #631: legacy links have no PIN, so PIN-gated fields never render.
  const card = withholdPinGatedFields(
    data[0],
    await getLegacyPinGatedFields(id),
  );

  // Issue #950: end-to-end freshness — record edit → responder-visible render.
  observeRecordFreshness("card_render", card.record_updated_at);

  after(async () => {
    try {
      await createAdminClient().rpc("record_legacy_card_access_event", {
        p_card_id: id,
      });
    } catch (accessEventError) {
      logError("Failed to record emergency-card access", accessEventError, {
        route: "/card/[id]",
      });
    }
  });

  // Issue #383: get_emergency_card deliberately never returns the card's
  // user_id (see the function's own comment), so ownership can't be
  // determined from `data`. Instead: if someone is signed in, look up
  // *their own* card_public_id (an ordinary read of their own row, already
  // permitted by RLS) and compare it to the route param.
  const {
    data: { user },
  } = await supabase.auth.getUser();
  let isOwner = false;
  if (user) {
    const { data: ownProfile } = await supabase
      .from("profiles")
      .select("card_public_id")
      .eq("user_id", user.id)
      .maybeSingle();
    isOwner = ownProfile?.card_public_id === id;
  }

  // Issue #528: resolve a short-lived signed URL for the avatar photo
  // server-side. Authorization is established: the card ID bearer model
  // permits viewing the photo just as it does the rest of the card data.
  const signedPhotoUrl = await getAvatarSignedUrl(data[0].photo_url);

  return (
    <>
      {/* EmergencyCardContent below renders its own full-page <main> wrapper
          (mx-auto max-w-xl px-4 py-8 ...), so this header only matches its
          horizontal alignment rather than duplicating the whole container. */}
      <header className="mx-auto flex w-full max-w-xl items-center justify-between px-4 pt-8 sm:px-6 sm:pt-16">
        <h1 className="text-lg font-semibold text-zinc-950 dark:text-zinc-50">
          Emergency card
        </h1>
        <a
          href={`mailto:support@lafiya.xyz?subject=Report%20an%20issue%20with%20card%20${encodeURIComponent(id)}&body=Card%20ID:%20${encodeURIComponent(id)}%0A%0APlease%20describe%20the%20issue%20you%20noticed:`}
          className="text-sm text-zinc-600 underline dark:text-zinc-400"
        >
          Report an issue
        </a>
      </header>
      <EmergencyCardContent
        card={
          (await isAttestationTrustDegraded())
            ? { ...card, trust_state: "unavailable" as const }
            : card
        }
        authorizationKind="legacy"
        isOwner={isOwner}
        signedPhotoUrl={signedPhotoUrl}
      />
    </>
  );
}
