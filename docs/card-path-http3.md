# Card-path HTTP/3 and TLS 0-RTT field report (#1077)

Spike measuring HTTP/2 vs HTTP/3 and cold vs resumed TLS for the public
emergency card path (`/card/[id]`, `/card/c/[token]`) on Nigerian mobile
carriers. Harness: [`bench/card-path-http3/`](../bench/card-path-http3/README.md).

## Method

- Probe a synthetic, non-existent card id so the edge/CDN path is exercised
  and the origin returns its normal 404. No patient data, no real capability
  token.
- Per carrier (MTN, Airtel, Glo, 9mobile), run `--samples 60` on each leg:
  `h2-cold` (fresh HTTP/2 session) and `h3-cold` (fresh HTTP/3 connection).
- Report p50/p95 TTFB per carrier and protocol from the harness JSON.

## Results

> **Pending field run.** The harness is committed; the numbers below are
> filled in from the per-carrier JSON runs (see `bench/card-path-http3/results/`).

| Carrier | h2-cold p50 (ms) | h2-cold p95 (ms) | h3-cold p50 (ms) | h3-cold p95 (ms) | Δ p50 |
| --- | --- | --- | --- | --- | --- |
| MTN | TBD | TBD | TBD | TBD | TBD |
| Airtel | TBD | TBD | TBD | TBD | TBD |
| Glo | TBD | TBD | TBD | TBD | TBD |
| 9mobile | TBD | TBD | TBD | TBD | TBD |

## Recommendation

> **Pending field run.** Decision rule: enable HTTP/3 at the edge if the
> median p50 TTFB improvement across carriers is **≥ 15%**; otherwise keep
> HTTP/2 and revisit when carrier HTTP/3 support improves.

## 0-RTT security analysis

TLS 1.3 0-RTT (early data) lets a resumed client send the request in the first
flight, saving one round trip. For the card path:

- **Replay risk.** 0-RTT data is not forward-secret and can be replayed by an
  attacker. The card path is a **GET** of a public, idempotent page, so replay
  has no state-changing effect — but any future state-changing endpoint
  (e.g. access logging, view counters, notify-contacts) must **not** accept
  0-RTT.
- **Capability tokens.** `/card/c/[token]` carries a bearer capability in the
  URL. 0-RTT does not weaken it beyond existing URL exposure, but the edge
  must not cache or log the token; replay of a GET is harmless.
- **Recommendation.** If HTTP/3 is enabled, allow 0-RTT only for idempotent
  GETs on the public card routes and reject early data on all POST/state
  endpoints at the edge.

## Follow-up implementation issue

> **Pending field run.** If the measured benefit is ≥ 15%, open a follow-up
> issue to enable HTTP/3 (and scoped 0-RTT) at the CDN/edge for the card path.
