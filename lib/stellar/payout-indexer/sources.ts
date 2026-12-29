import {
  Address,
  FeeBumpTransaction,
  Horizon,
  scValToNative,
  TransactionBuilder,
  rpc,
  type xdr,
} from "@stellar/stellar-sdk";

import type {
  AnchorTransactionRecord,
  AnchorTransactionSource,
  AttestationEvent,
  AttestationSource,
  EventPage,
  PayoutEvent,
  PayoutSource,
} from "./types";
import { BoundedMap } from "@/lib/bounded-map";
import { Asset } from "@/lib/stellar/assets";

const RECORD_HASH_PATTERN = /^[0-9a-f]{64}$/;

const TRUSTLINE_CACHE_TTL_MS = 5 * 60 * 1000;

export type TrustlineStatus =
  | "healthy"
  | "no_account"
  | "no_trustline"
  | "zero_limit"
  | "unauthorized";

/**
 * SEP-29: an account that requires a memo on every incoming payment. Payouts
 * to such accounts must carry the payout reference memo (they always do), and
 * a missing memo is a hard failure rather than a silent drop.
 */
export interface MemoRequiredCheck {
  memoRequired: boolean;
  /** SEP-29 `config.memo_required` value when the account advertises one. */
  configValue: string | null;
}

export interface TrustlineCheck {
  status: TrustlineStatus;
  authorized: boolean;
  limit: string | null;
  balance: string | null;
}

export interface AnchorTransactionRecord {
  anchorTransactionId: string;
  stellarTransactionHash: string | null;
  status: "pending" | "completed" | "refunded" | "expired" | "error";
  rawStatus: string;
  amountIn: string | null;
  amountOut: string | null;
  amountFee: string | null;
  assetCode: string | null;
  updatedAt: string | null;
}

export interface AnchorTransactionSource {
  ingest(): Promise<AnchorTransactionRecord[]>;
  read(
    cursor: string | null,
    startCursor?: string,
  ): Promise<EventPage<AnchorTransactionRecord>>;
}

interface CachedTrustlineCheck {
  expiresAt: number;
  check: TrustlineCheck;
}

interface CachedMemoRequiredCheck {
  expiresAt: number;
  check: MemoRequiredCheck;
}

/**
 * SEP-29 memo-required detection from an account's `data` entries. The
 * `config.memo_required` data entry is present (any value) when the account
 * requires a memo on incoming payments.
 */
export function memoRequiredFromAccountData(
  data: Record<string, string> | undefined | null,
): MemoRequiredCheck {
  const value = data?.["config.memo_required"];
  return {
    memoRequired: value !== undefined && value !== null,
    configValue: value ?? null,
  };
}

export function recordHashFromMemo(
  memoType: string,
  memo: string,
): string | null {
  if (memoType !== "hash") return null;
  const normalized = memo.toLowerCase();
  if (RECORD_HASH_PATTERN.test(normalized)) return normalized;
  try {
    const decoded = Buffer.from(memo, "base64").toString("hex");
    return RECORD_HASH_PATTERN.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function operationsFromEnvelope(
  envelope: xdr.TransactionEnvelope,
  networkPassphrase: string,
) {
  const transaction = TransactionBuilder.fromXDR(
    envelope.toXDR("base64"),
    networkPassphrase,
  );
  return transaction instanceof FeeBumpTransaction
    ? transaction.innerTransaction.operations
    : transaction.operations;
}

export class SorobanAttestationSource implements AttestationSource {
  private readonly server: rpc.Server;

  constructor(
    rpcUrl: string,
    private readonly contractId: string,
    private readonly networkPassphrase: string,
    private readonly pageSize = 100,
  ) {
    this.server = new rpc.Server(rpcUrl, {
      allowHttp: new URL(rpcUrl).protocol === "http:",
    });
  }

  async read(
    cursor: string | null,
    startLedger: number,
  ): Promise<EventPage<AttestationEvent>> {
    const response = await this.server.getTransactions(
      cursor
        ? { pagination: { cursor, limit: this.pageSize } }
        : { startLedger, pagination: { limit: this.pageSize } },
    );
    const events: AttestationEvent[] = [];

    for (const transaction of response.transactions) {
      if (transaction.status !== rpc.Api.GetTransactionStatus.SUCCESS) continue;
      for (const operation of operationsFromEnvelope(
        transaction.envelopeXdr,
        this.networkPassphrase,
      )) {
        if (operation.type !== "invokeHostFunction") continue;
        if (operation.func.switch().name !== "hostFunctionTypeInvokeContract") {
          continue;
        }
        const invocation = operation.func.invokeContract();
        if (
          Address.fromScAddress(invocation.contractAddress()).toString() !==
            this.contractId ||
          invocation.functionName().toString() !== "attest"
        ) {
          continue;
        }
        const args = invocation.args();
        if (args.length < 3) continue;
        const recordHashValue = scValToNative(args[0]);
        const attesterValue = scValToNative(args[1]);
        const timestampValue = scValToNative(args[2]);
        const recordHash = Buffer.isBuffer(recordHashValue)
          ? recordHashValue.toString("hex")
          : "";
        const stellarAddress = String(attesterValue);
        const timestamp = Number(timestampValue);
        if (
          !RECORD_HASH_PATTERN.test(recordHash) ||
          !Number.isSafeInteger(timestamp)
        ) {
          continue;
        }
        events.push({
          recordHash,
          stellarAddress,
          attestedAt: new Date(timestamp * 1000).toISOString(),
          transactionHash: transaction.txHash,
          ledger: transaction.ledger,
        });
      }
    }
    return { events, cursor: response.cursor };
  }
}

export class HorizonPayoutSource implements PayoutSource {
  private readonly server: Horizon.Server;
  // TTL-checked on read; bounded so expired entries cannot accumulate.
  private readonly trustlineCache = new BoundedMap<string, CachedTrustlineCheck>(
    10_000,
  );
  // SEP-29 memo-required flags, same TTL/bounds as the trustline cache.
  private readonly memoRequiredCache = new BoundedMap<
    string,
    CachedMemoRequiredCheck
  >(10_000);

  private readonly usdc: Asset;

  constructor(
    horizonUrl: string,
    private readonly poolAddress: string,
    usdcIssuer: string,
    private readonly pageSize = 100,
    usdcAssetCode = "USDC",
  ) {
    this.usdc = Asset.of(usdcAssetCode, usdcIssuer);
    this.server = new Horizon.Server(horizonUrl, {
      allowHttp: new URL(horizonUrl).protocol === "http:",
    });
  }

  /**
   * Preflight a payout recipient's USDC trustline before settlement.
   * Results are cached for 5 minutes to avoid hammering Horizon.
   */
  async checkTrustline(stellarAddress: string): Promise<TrustlineCheck> {
    const cached = this.trustlineCache.get(stellarAddress);
    if (cached && cached.expiresAt > Date.now()) return cached.check;

    let check: TrustlineCheck;
    try {
      const account = await this.server.accounts().accountId(stellarAddress).call();
      const trustline = account.balances.find((balance) =>
        this.usdc.matchesHorizonAsset(balance),
      );
      if (!trustline) {
        check = {
          status: "no_trustline",
          authorized: false,
          limit: null,
          balance: null,
        };
      } else {
        const limit = trustline.limit ?? "0";
        const authorized = trustline.is_authorized !== false;
        let status: TrustlineStatus = "healthy";
        if (!authorized) status = "unauthorized";
        else if (Number(limit) <= 0) status = "zero_limit";
        check = {
          status,
          authorized,
          limit,
          balance: trustline.balance ?? null,
        };
      }
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (status === 404) {
        check = {
          status: "no_account",
          authorized: false,
          limit: null,
          balance: null,
        };
      } else {
        throw error;
      }
    }

    this.trustlineCache.set(stellarAddress, {
      expiresAt: Date.now() + TRUSTLINE_CACHE_TTL_MS,
      check,
    });
    return check;
  }

  /**
   * Returns true only when the recipient can receive USDC right now.
   */
  async canReceiveUsdc(stellarAddress: string): Promise<boolean> {
    const check = await this.checkTrustline(stellarAddress);
    return check.status === "healthy";
  }

  /**
   * SEP-29 preflight: does this recipient require a memo on incoming payments?
   * Cached for 5 minutes like the trustline check. A missing account is not
   * memo-required (the payment will fail on `no_account` instead).
   */
  async checkMemoRequired(stellarAddress: string): Promise<MemoRequiredCheck> {
    const cached = this.memoRequiredCache.get(stellarAddress);
    if (cached && cached.expiresAt > Date.now()) return cached.check;

    let check: MemoRequiredCheck;
    try {
      const account = await this.server.accounts().accountId(stellarAddress).call();
      check = memoRequiredFromAccountData(account.data);
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response
        ?.status;
      if (status !== 404) throw error;
      check = { memoRequired: false, configValue: null };
    }

    this.memoRequiredCache.set(stellarAddress, {
      expiresAt: Date.now() + TRUSTLINE_CACHE_TTL_MS,
      check,
    });
    return check;
  }

  async read(
    cursor: string | null,
    startCursor = "0",
  ): Promise<EventPage<PayoutEvent>> {
    const page = await this.server
      .payments()
      .forAccount(this.poolAddress)
      .cursor(cursor ?? startCursor)
      .order("asc")
      .limit(this.pageSize)
      .call();
    const events: PayoutEvent[] = [];

    for (const operation of page.records) {
      if (
        operation.type !== "payment" ||
        operation.from !== this.poolAddress ||
        operation.asset_code !== "USDC" ||
        operation.asset_issuer !== this.usdcIssuer
      ) {
        continue;
      }
      const transaction = await operation.transaction();
      const memoReference = recordHashFromMemo(
        transaction.memo_type,
        transaction.memo ?? "",
      );
      // SEP-29: a memo-required recipient must never be settled from a
      // memo-less payment -- there is no reference to reconcile against.
      if (!memoReference) continue;
      events.push({
        recordHash: memoReference,
        stellarAddress: operation.to,
        amountUsdc: operation.amount,
        transactionHash: operation.transaction_hash,
        paidAt: operation.created_at,
        pagingToken: operation.paging_token,
        memoReference,
      });
    }

    return {
      events,
      cursor: page.records.at(-1)?.paging_token ?? cursor ?? startCursor,
    };
  }
}

const ANCHOR_STATUS_MAP: Record<string, AnchorTransactionRecord["status"]> = {
  pending_user_transfer_start: "pending",
  pending_user_transfer_complete: "pending",
  pending_external: "pending",
  pending_anchor: "pending",
  pending_stellar: "pending",
  pending_trust: "pending",
  pending_user: "pending",
  incomplete: "pending",
  completed: "completed",
  refunded: "refunded",
  expired: "expired",
  error: "error",
  no_market: "error",
  too_small: "error",
  too_large: "error",
  pending_customer_info_update: "pending",
};

export interface AnchorStatementRow {
  anchorTransactionId: string;
  stellarTransactionHash: string | null;
  status: string;
  amountIn: string | null;
  amountOut: string | null;
  amountFee: string | null;
  assetCode: string | null;
  updatedAt: string | null;
}

/**
 * Normalized anchor transaction/statement store. Rows are keyed on the anchor
 * transaction ID and the Stellar transaction hash so reconciliation can join
 * the anchor leg against the internal ledger and on-chain settlement.
 */
export interface AnchorTransactionStore {
  upsert(record: AnchorTransactionRecord): Promise<void>;
  list(): Promise<AnchorTransactionRecord[]>;
}

export class InMemoryAnchorTransactionStore implements AnchorTransactionStore {
  private readonly byAnchorId = new Map<string, AnchorTransactionRecord>();
  private readonly byStellarHash = new Map<string, string>();

  async upsert(record: AnchorTransactionRecord): Promise<void> {
    const existing = this.byAnchorId.get(record.anchorTransactionId);
    const merged: AnchorTransactionRecord = {
      ...existing,
      ...record,
      stellarTransactionHash:
        record.stellarTransactionHash ?? existing?.stellarTransactionHash ?? null,
    };
    this.byAnchorId.set(merged.anchorTransactionId, merged);
    if (merged.stellarTransactionHash) {
      this.byStellarHash.set(merged.stellarTransactionHash, merged.anchorTransactionId);
    }
  }

  async list(): Promise<AnchorTransactionRecord[]> {
    return [...this.byAnchorId.values()];
  }

  findByStellarHash(hash: string): AnchorTransactionRecord | undefined {
    const anchorId = this.byStellarHash.get(hash);
    return anchorId ? this.byAnchorId.get(anchorId) : undefined;
  }
}

function normalizeAnchorStatus(raw: string | undefined | null): AnchorTransactionRecord["status"] {
  if (!raw) return "pending";
  return ANCHOR_STATUS_MAP[raw] ?? "pending";
}

function parseStatementRow(row: AnchorStatementRow): AnchorTransactionRecord {
  return {
    anchorTransactionId: row.anchorTransactionId,
    stellarTransactionHash: row.stellarTransactionHash,
    status: normalizeAnchorStatus(row.status),
    rawStatus: row.status,
    amountIn: row.amountIn,
    amountOut: row.amountOut,
    amountFee: row.amountFee,
    assetCode: row.assetCode,
    updatedAt: row.updatedAt,
  };
}

/**
 * Ingests SEP-24/31 `GET /transactions` status and settlement statements into
 * the normalized anchor transaction table. The anchor leg is keyed on the
 * anchor transaction ID and the Stellar transaction hash.
 */
export class SepAnchorTransactionSource implements AnchorTransactionSource {
  constructor(
    private readonly anchorBaseUrl: string,
    private readonly store: AnchorTransactionStore,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async fetchTransactionsPage(
    cursor: string | null,
  ): Promise<{ transactions: AnchorStatementRow[]; cursor: string | null }> {
    const url = new URL("/transactions", this.anchorBaseUrl);
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await this.fetchImpl(url.toString(), {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `Anchor transactions request failed: ${response.status} ${response.statusText}`,
      );
    }
    const body = (await response.json()) as {
      transactions?: AnchorStatementRow[];
    };
    const transactions = body.transactions ?? [];
    return {
      transactions,
      cursor: transactions.at(-1)?.anchorTransactionId ?? cursor,
    };
  }

  async ingest(): Promise<AnchorTransactionRecord[]> {
    const ingested: AnchorTransactionRecord[] = [];
    let cursor: string | null = null;
    // Bounded pagination to avoid unbounded loops against a misbehaving anchor.
    for (let page = 0; page < 100; page += 1) {
      const { transactions, cursor: nextCursor } =
        await this.fetchTransactionsPage(cursor);
      for (const row of transactions) {
        const record = parseStatementRow(row);
        await this.store.upsert(record);
        ingested.push(record);
      }
      if (!nextCursor || nextCursor === cursor || transactions.length === 0) {
        break;
      }
      cursor = nextCursor;
    }
    return ingested;
  }

  async read(
    cursor: string | null,
    _startCursor = "0",
  ): Promise<EventPage<AnchorTransactionRecord>> {
    const { transactions, cursor: nextCursor } =
      await this.fetchTransactionsPage(cursor);
    const events: AnchorTransactionRecord[] = [];
    for (const row of transactions) {
      const record = parseStatementRow(row);
      await this.store.upsert(record);
      events.push(record);
    }
    return { events, cursor: nextCursor ?? cursor ?? "0" };
  }
}
