/**
 * PII-free payout receipt view (issue #1064).
 *
 * Renders only the on-chain transaction hash, the settled USDC amount, the
 * naira equivalent with its FX timestamp, and the payout period. It must never
 * render the CHW's name, phone number, or any other identifying field.
 *
 * Not routed yet: `payout_settlements` does not store the naira amount, FX
 * timestamp or period, so there is no data source to load a record from.
 */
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
