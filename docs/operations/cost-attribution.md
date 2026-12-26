# Per-feature cost attribution

**Issue:** #1084 — Per-feature cost attribution across hosting, database, SMS and RPC providers

## Tagging at source

Every metered operation records a coarse, PHI-free tag `(provider, feature, unit)`
into the usage ledger (`lib/cost-attribution.ts`):

| Provider   | Feature label example            | Unit      | Tagged at |
|------------|----------------------------------|-----------|-----------|
| `hosting`  | `card_view`, `profile_update`    | `request` | route class in `lib/logging/logger.ts` |
| `database` | `card_lookup`, `consent_write`   | `query`   | DB query tag per repository call |
| `sms`      | `sms.security.new_signin`        | `segment` | SMS template id in `lib/notifications/routing.ts` |
| `rpc`      | `rpc.submit`, `rpc.simulate`     | `call`    | Stellar RPC call type |

Labels are never raw paths, phone numbers, template bodies, or patient
identifiers.

## Allocation method

1. Provider billing exports (hosting, database, SMS, RPC) are imported per
   UTC month as invoice lines in minor units.
2. Each provider's invoice total is allocated to features in proportion to
   that provider's tagged usage share for the period.
3. Anything not matched to tagged usage (untagged traffic, minimums, taxes,
   rounding) is reported as the **unallocated remainder**.
4. **Acceptance gate:** the unallocated remainder must stay under **15%** of
   the invoice total (`MAX_UNALLOCATED_SHARE = 0.15`). The report exposes
   `withinRemainderBudget` per provider and overall.

## Unit costs over time

For each feature row, `unitCostMinor = allocatedMinor / outcomes` (null when
there are no outcomes). Monthly reports are retained so unit cost per outcome
can be trended over time.

## Budget alerts

`DEFAULT_BUDGET_RULES` defines a monthly limit per provider. `evaluateBudgets`
emits a `warning` alert at ≥ 80% of the limit and a `critical` alert at ≥ 100%.

## Monthly report

`GET /api/admin/cost-report?period=YYYY-MM&format=json|csv` (admin session
required) returns the allocation report, unit costs and budget alerts.
