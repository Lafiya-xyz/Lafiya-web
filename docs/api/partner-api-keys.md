# Partner API keys, quotas and usage (#809)

## Keys
- Format: `lfy_live_<30 base62 chars>_<6 base62 chars>`, sent as `Authorization: Bearer <key>`.
  The last segment is the CRC-32 of everything before the final `_`, so a
  key can be checked offline. Keys issued before this format
  (`lfy_<12 hex>_<43 base64url>`) are still accepted until they expire.
- Secret scanners can match the fixed `lfy_live_` prefix. The repo's
  `scripts/scan-secrets.mjs` applies the same checksum.
- Shown **once** at issue time (`issuePartnerKey`); only the SHA-256 hash is stored.
- Scoped: the attestation lookup requires `attestation:read`.
- Rotation (`rotatePartnerKey`) issues a new key and sets `expires_at` on the
  old one (default overlap 7 days) so integrations can switch without downtime.

## Leaked-key reports
`POST /api/partner/secret-scanning` accepts a JSON array of
`{ token, type, url, source }` from a secret scanner (e.g. GitHub's secret
scanning partner program). Requests must carry the scanner's signature in
`Github-Public-Key-Identifier` / `Github-Public-Key-Signature` (ECDSA P-256
SHA-256 over the raw body). Unsigned or mis-signed requests get `401`.

For each token that matches a partner key, the key is revoked at once with
no overlap window. The response labels each token `revoked` or
`false_positive`. Revocation, the `partner_api_key_events` audit row and the
`partner_api_key:key_revoked` outbox event share one transaction. Repeat
reports return `already_revoked` and emit no second event. A failed
revocation returns `5xx` so the scanner retries.

## Quotas
Each key has `rate_per_minute` and `monthly_quota`, enforced atomically in
Postgres (`partner_api_consume`) so concurrent requests across instances can
never exceed them. Rejected requests are not charged.

## Error semantics
| Status | Meaning |
| --- | --- |
| `401` | Missing, malformed, unknown, revoked or expired key |
| `403` | Key lacks the endpoint's scope |
| `429` | Per-minute or monthly quota exhausted |

Every metered response carries `RateLimit-Limit`, `RateLimit-Remaining` and
`RateLimit-Reset` (seconds) for the tighter of the two windows. A `429` adds
`Retry-After` (seconds until the exhausted window resets — up to the start
of next UTC month for the monthly quota).

## Usage reporting
Counters are kept per key, UTC month, endpoint **template** and status class
(`2xx`…`5xx`). No record hashes, IPs or patient identifiers are stored.
- Partner: `GET /api/partner/usage?period=YYYY-MM` (own key).
- Admin: `GET /api/admin/partner-usage?period=YYYY-MM[&partner=<id>]`.
