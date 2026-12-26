# Edge firewall and bot rules

Issue #1042. Edge rules run at Cloudflare in front of the Vercel origin, so
volumetric scraping of `/card/*`, credential stuffing on `/signin` and `/signup`,
and SMS pumping are stopped before a function runs. Rules are Terraform in
[`infra/terraform/edge-firewall.tf`](../../infra/terraform/edge-firewall.tf);
their variables are in [`infra/terraform/variables.tf`](../../infra/terraform/variables.tf).
Application-level rate limits are unchanged.

## Rules

| Rule (`edge_rule_modes` key) | Phase | Matches | Enforcing action |
| --- | --- | --- | --- |
| `auth_geo_challenge` | custom | `edge_auth_paths` when the threat score is above `edge_auth_threat_score` or the country is not in `edge_auth_allowed_countries` | managed challenge |
| `sms_asn_block` | custom | `edge_sms_paths` from an ASN in `edge_sms_blocked_asns` (rule omitted while the list is empty) | block |
| `card_ip_rate_limit` | rate | `/card/*`, more than `edge_card_requests_per_minute` per IP per 60 s | managed challenge |
| `managed_ruleset` | managed | Cloudflare Managed Ruleset | default ruleset actions |

Every rule runs in `log` mode until it is promoted. In `log` mode the match is
recorded in firewall events and nothing is challenged or blocked.

## Rollout: log, then enforce

1. **Ship in log mode.** The defaults in `edge_rule_modes` are all `log`. Apply.
   Set `edge_rule_shadow_started_at.<rule>` to the apply time (RFC 3339) so the
   shadow window is recorded in the repo.
2. **Shadow for 7 days.** Review firewall events. Confirm no false positives on
   synthetic responder traffic from Nigerian vantage points, and record the
   evidence (run ids, match counts per rule) in the promotion PR.
3. **Promote.** In a PR, set `edge_rule_modes.<rule> = "enforce"` and set
   `edge_rule_promoted_at.<rule>` to the approval time. Terraform's
   precondition fails the plan if the promotion date is less than 7 days after
   the shadow start, so the window cannot be skipped by accident. The PR goes
   through normal review; a second reviewer approves the promotion.

`edge_auth_allowed_countries` and `edge_sms_blocked_asns` are placeholders to
confirm with product and on-call before enforcing. An empty
`edge_sms_blocked_asns` means the ASN rule is not created.

## Observability

- Firewall events go to the Logpush job `lafiya-edge-firewall-events`, enabled by
  setting `edge_logpush_destination` from CI secrets. Until then the job is not
  created and events are visible only in the Cloudflare dashboard.
- Alert: `edge_firewall_match_spike` in
  [`ops/alerts/catalog.json`](../../ops/alerts/catalog.json). It is a warn-level
  alert on per-rule match counts over 5-minute windows against a 7-day baseline.
  It routes to `public-card` in [`ops/alerts/routing.json`](../../ops/alerts/routing.json).
- Checks: `npm run alerts:check` and `npm run oncall:check` validate the catalog
  and routing.

## Drift

`terraform plan` shows the rules. A dashboard edit that is not reflected in
Terraform shows as drift on the next plan. Before any apply, run
`terraform plan` from `infra/terraform` and confirm the Cloudflare ruleset changes
are the ones intended.

## Break-glass: disable the rules during an incident

Use this when an edge rule is blocking or challenging legitimate traffic, or when
an incident needs every edge rule off.

1. **Fastest, one rule.** In the Cloudflare dashboard, open *Security > WAF* (or
   *Security > Rate limiting rules*), find the rule by its description
   (`auth-geo-challenge`, `sms-route-known-bad-asn-block`, `card-ip-ceiling`,
   `cloudflare-managed-ruleset`) and disable it.
2. **All edge rules.** Set `edge_break_glass = true` in a PR and apply through the
   normal Terraform path. This disables every rule on the next apply.
3. **Reconcile.** After the incident, either revert the dashboard change or
   re-enable in Terraform, so the next `terraform plan` shows no drift.

Break-glass does not change the application's own limits. If the origin is being
overwhelmed, use the platform controls in [`mainnet-assurance.md`](mainnet-assurance.md).

## Alert: edge firewall match spike

Triggered by `edge_firewall_match_spike`. A sudden jump in a rule's match count
usually means one of:

- a scraper or stuffing wave (expected; confirm the source ASN and path);
- a false positive from a new client or carrier (check the sample of matched
  requests, then move the rule back to `log` through a PR, or use the dashboard
  toggle above while the PR is reviewed).

Owner: on-call platform. Escalation: [`ops/alerts/routing.json`](../../ops/alerts/routing.json)
(`public-card`).
