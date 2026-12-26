import { NextResponse } from "next/server";
import { z } from "zod";

import { createClient } from "@/lib/supabase/server";
import type { ChwPayoutStatus } from "@/lib/supabase/types";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const STROOPS_PER_USDC = 10_000_000n;
const TRANSACTION_HASH_PATTERN = /^[0-9a-f]{64}$/i;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const cursorSchema = z.object({
  attestedAt: z.string().datetime({ offset: true }),
  id: z.string().regex(UUID_PATTERN),
});

const payoutRowSchema = z.object({
  id: z.string().regex(UUID_PATTERN),
  attested_at: z.string().datetime({ offset: true }),
  amount_usdc: z.union([z.number(), z.string()]),
  status: z.enum(["pending", "paid"]),
  payout_tx_hash: z.string().nullable(),
  paid_at: z.string().datetime({ offset: true }).nullable(),
});

const accrualRowSchema = z.object({
  amount_stroops: z.union([z.number(), z.string()]),
  created_at: z.string().datetime({ offset: true }),
});

const rateCardSchema = z.object({
  min_payout_stroops: z.union([z.number(), z.string()]),
  max_accrual_age_days: z.union([z.number(), z.string()]),
});

type PayoutRow = z.infer<typeof payoutRowSchema>;

interface AccrualSummary {
  accruedBalanceStroops: string;
  accruedBalanceUsdc: number;
  thresholdStroops: string | null;
  maxAccrualAgeDays: number | null;
  expectedReleaseAt: string | null;
  releaseReason: "threshold" | "max_age" | null;
}

function toBigInt(value: number | string): bigint | null {
  try {
    if (typeof value === "number") {
      if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
      return BigInt(value);
    }
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

function stroopsToUsdc(stroops: bigint): number {
  const whole = stroops / STROOPS_PER_USDC;
  const fraction = stroops % STROOPS_PER_USDC;
  return Number(whole) + Number(fraction) / Number(STROOPS_PER_USDC);
}

function computeAccrualSummary(
  accruals: unknown[],
  rateCard: unknown | null,
): AccrualSummary | null {
  let totalStroops = 0n;
  let oldestCreatedAt: number | null = null;

  for (const row of accruals) {
    const parsed = accrualRowSchema.safeParse(row);
    if (!parsed.success) return null;
    const amount = toBigInt(parsed.data.amount_stroops);
    if (amount === null || amount < 0n) return null;
    totalStroops += amount;
    const createdAt = Date.parse(parsed.data.created_at);
    if (!Number.isFinite(createdAt)) return null;
    if (oldestCreatedAt === null || createdAt < oldestCreatedAt) {
      oldestCreatedAt = createdAt;
    }
  }

  let thresholdStroops: bigint | null = null;
  let maxAccrualAgeDays: number | null = null;

  if (rateCard !== null) {
    const parsedRateCard = rateCardSchema.safeParse(rateCard);
    if (!parsedRateCard.success) return null;
    const threshold = toBigInt(parsedRateCard.data.min_payout_stroops);
    if (threshold === null || threshold < 0n) return null;
    thresholdStroops = threshold;
    const ageDays = toBigInt(parsedRateCard.data.max_accrual_age_days);
    if (ageDays === null || ageDays < 0n) return null;
    maxAccrualAgeDays = Number(ageDays);
  }

  let expectedReleaseAt: string | null = null;
  let releaseReason: AccrualSummary["releaseReason"] = null;

  if (totalStroops > 0n) {
    const ageReleaseAt =
      oldestCreatedAt !== null && maxAccrualAgeDays !== null
        ? oldestCreatedAt + maxAccrualAgeDays * 24 * 60 * 60 * 1000
        : null;

    if (thresholdStroops !== null && totalStroops >= thresholdStroops) {
      releaseReason = "threshold";
      expectedReleaseAt = new Date().toISOString();
    } else if (ageReleaseAt !== null) {
      releaseReason = "max_age";
      expectedReleaseAt = new Date(ageReleaseAt).toISOString();
    }
  }

  return {
    accruedBalanceStroops: totalStroops.toString(),
    accruedBalanceUsdc: stroopsToUsdc(totalStroops),
    thresholdStroops: thresholdStroops === null ? null : thresholdStroops.toString(),
    maxAccrualAgeDays,
    expectedReleaseAt,
    releaseReason,
  };
}

export interface ValidationError {
  field: string;
  message: string;
}

function decodeCursor(
  value: string | null,
): ReturnType<typeof cursorSchema.parse> | null | { error: ValidationError } {
  if (!value) return null;

  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const result = cursorSchema.safeParse(JSON.parse(decoded));
    if (!result.success) {
      const firstIssue = result.error.issues[0];
      const field = firstIssue?.path.join(".") || "cursor";
      return {
        error: {
          field: `cursor.${field}`,
          message: firstIssue?.message ?? "Invalid cursor field",
        },
      };
    }
    return result.data;
  } catch {
    return {
      error: {
        field: "cursor",
        message: "Cursor is not valid base64url-encoded JSON",
      },
    };
  }
}

function encodeCursor(row: PayoutRow) {
  return Buffer.from(
    JSON.stringify({ attestedAt: row.attested_at, id: row.id }),
  ).toString("base64url");
}

function transactionUrl(transactionHash: string) {
  const network =
    process.env.STELLAR_NETWORK_PASSPHRASE?.includes("Test")
      ? "testnet"
      : "public";
  return `https://stellar.expert/explorer/${network}/tx/${transactionHash}`;
}

function serializePayout(row: unknown) {
  const parsed = payoutRowSchema.safeParse(row);
  if (!parsed.success) return null;

  const amount = Number(parsed.data.amount_usdc);
  if (!Number.isFinite(amount) || amount < 0) return null;

  const payoutTxHash = parsed.data.payout_tx_hash;
  if (payoutTxHash !== null && !TRANSACTION_HASH_PATTERN.test(payoutTxHash)) {
    return null;
  }
  if (parsed.data.status === "paid" && payoutTxHash === null) return null;

  return {
    id: parsed.data.id,
    status: parsed.data.status satisfies ChwPayoutStatus,
    amountUsdc: amount,
    attestedAt: parsed.data.attested_at,
    paidAt: parsed.data.paid_at,
    payoutTxHash,
    transactionUrl: payoutTxHash ? transactionUrl(payoutTxHash) : null,
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const rawLimit = searchParams.get("limit");
  const requestedLimit = Number(rawLimit ?? DEFAULT_PAGE_SIZE);

  if (rawLimit !== null && (!Number.isInteger(requestedLimit) || requestedLimit < 1)) {
    return NextResponse.json(
      {
        error: "Validation failed",
        fields: [
          {
            field: "limit",
            message: `Must be a positive integer between 1 and ${MAX_PAGE_SIZE}`,
          },
        ],
      },
      { status: 400 },
    );
  }

  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE;
  const cursorResult = decodeCursor(searchParams.get("cursor"));

  if (cursorResult !== null && "error" in cursorResult) {
    return NextResponse.json(
      {
        error: "Validation failed",
        fields: [cursorResult.error],
      },
      { status: 400 },
    );
  }

  const cursor = cursorResult;

  try {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let query = supabase
      .from("chw_payouts")
      .select("id,attested_at,amount_usdc,status,payout_tx_hash,paid_at")
      .eq("chw_id", user.id)
      .order("attested_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit + 1);

    if (cursor) {
      query = query.or(
        `attested_at.lt.${cursor.attestedAt},and(attested_at.eq.${cursor.attestedAt},id.lt.${cursor.id})`,
      );
    }

    const { data, error } = await query;
    if (error) {
      return NextResponse.json({ error: "Unable to load payout history" }, { status: 500 });
    }

    const rows = (data ?? []).map(serializePayout);
    if (rows.some((row) => row === null)) {
      return NextResponse.json({ error: "Invalid payout data" }, { status: 500 });
    }

    const hasMore = rows.length > limit;
    const payouts = rows.slice(0, limit);
    const lastRow = data?.[limit - 1];

    const { data: accrualData, error: accrualError } = await supabase
      .from("chw_payout_accruals")
      .select("amount_stroops,created_at")
      .eq("chw_id", user.id)
      .eq("settled", false);

    if (accrualError) {
      return NextResponse.json({ error: "Unable to load payout history" }, { status: 500 });
    }

    const { data: rateCardData, error: rateCardError } = await supabase
      .from("rate_cards")
      .select("min_payout_stroops,max_accrual_age_days")
      .eq("is_active", true)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (rateCardError) {
      return NextResponse.json({ error: "Unable to load payout history" }, { status: 500 });
    }

    const accrualSummary = computeAccrualSummary(accrualData ?? [], rateCardData ?? null);
    if (accrualSummary === null) {
      return NextResponse.json({ error: "Invalid payout data" }, { status: 500 });
    }

    return NextResponse.json({
      payouts,
      nextCursor: hasMore && lastRow ? encodeCursor(lastRow) : null,
      hasMore,
      accrual: accrualSummary,
    });
  } catch {
    return NextResponse.json({ error: "Unable to load payout history" }, { status: 500 });
  }
}
