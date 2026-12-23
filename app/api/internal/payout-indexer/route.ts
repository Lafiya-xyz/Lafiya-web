import { NextResponse } from "next/server";

import { serverEnv } from "@/lib/env-server";
import { leasedRunner } from "@/lib/jobs/lease";
import { logError } from "@/lib/logging/logger";
import { getRuntimeConfig } from "@/lib/runtime-config";
import { verifyBearer } from "@/lib/security/bearer";
import { PayoutIndexer } from "@/lib/stellar/payout-indexer/indexer";
import {
  HorizonPayoutSource,
  SorobanAttestationSource,
} from "@/lib/stellar/payout-indexer/sources";
import { SupabasePayoutIndexerStore } from "@/lib/stellar/payout-indexer/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function configured() {
  if (!getRuntimeConfig().payoutIndexer.enabled) {
    return null;
  }
  const {
    ATTESTATION_CONTRACT_ID,
    CHW_INCENTIVE_POOL_ADDRESS,
    PAYOUT_INDEXER_CRON_SECRET,
    PAYOUT_INDEXER_CRON_SECRET_PREVIOUS,
    PAYOUT_INDEXER_START_LEDGER,
    SOROBAN_RPC_URL,
    STELLAR_HORIZON_URL,
    STELLAR_NETWORK_PASSPHRASE,
    STELLAR_USDC_ISSUER,
  } = serverEnv;
  if (
    !ATTESTATION_CONTRACT_ID ||
    !CHW_INCENTIVE_POOL_ADDRESS ||
    !PAYOUT_INDEXER_CRON_SECRET ||
    !PAYOUT_INDEXER_START_LEDGER ||
    !STELLAR_HORIZON_URL ||
    !STELLAR_USDC_ISSUER
  ) {
    return null;
  }
  return {
    contractId: ATTESTATION_CONTRACT_ID,
    poolAddress: CHW_INCENTIVE_POOL_ADDRESS,
    cronSecrets: [
      PAYOUT_INDEXER_CRON_SECRET,
      PAYOUT_INDEXER_CRON_SECRET_PREVIOUS,
    ].filter((secret): secret is string => Boolean(secret)),
    startLedger: PAYOUT_INDEXER_START_LEDGER,
    rpcUrl: SOROBAN_RPC_URL,
    horizonUrl: STELLAR_HORIZON_URL,
    networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
    usdcIssuer: STELLAR_USDC_ISSUER,
  };
}

export async function POST(request: Request) {
  const config = configured();
  if (!config) {
    return NextResponse.json(
      { error: "Payout indexer is not configured" },
      { status: 503 },
    );
  }
  if (!verifyBearer(request, config.cronSecrets)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const indexer = new PayoutIndexer(
    new SupabasePayoutIndexerStore(),
    new SorobanAttestationSource(
      config.rpcUrl,
      config.contractId,
      config.networkPassphrase,
    ),
    new HorizonPayoutSource(
      config.horizonUrl,
      config.poolAddress,
      config.usdcIssuer,
    ),
    config.startLedger,
    serverEnv.PAYOUT_INDEXER_START_PAYMENT_CURSOR,
    leasedRunner,
  );

  // The single documented execution path (ADR-007): run one leased,
  // idempotent indexing pass inline. Cursors advance only after their page
  // has been applied, so a crash or a scheduler retry replays the page
  // harmlessly instead of skipping a ledger range.
  try {
    const summary = await indexer.runOnce();
    // Pick JSON-safe fields explicitly: the full summary carries bigint
    // ledger checkpoints, which JSON.stringify cannot serialize.
    return NextResponse.json({
      attestations: summary.attestations,
      payments: summary.payments,
      attestationCursor: summary.attestationCursor,
      paymentCursor: summary.paymentCursor,
      conflictCount: summary.conflictCount,
    });
  } catch (error) {
    logError("Payout indexer run failed", error);
    return NextResponse.json(
      { error: "Payout indexer run failed" },
      { status: 500 },
    );
  }
}

