# ---------------------------------------------------------------------------
# Edge firewall, bot and rate rules (issue #1042)
#
# Rules run at Cloudflare, in front of the Vercel origin, so blocked or
# challenged traffic never reaches a function. Application-level limits stay
# in place (out of scope here).
#
# Every rule has a per-rule mode in var.edge_rule_modes:
#   log     - shadow mode: the rule matches and is logged, nothing is enforced.
#   enforce - the rule takes its enforcing action (challenge or block).
# A rule may only be set to enforce once its shadow window has run for at
# least 7 days (see edge_promotion_ok below) and the promotion date is recorded.
# Runbook: docs/operations/edge-firewall.md
# ---------------------------------------------------------------------------

locals {
  # Cloudflare Managed Ruleset (https://developers.cloudflare.com/waf/managed-rules/).
  edge_managed_ruleset_id = "efb7b8c949ac4650a09736fc376e9aee"

  edge_enforce = { for name, mode in var.edge_rule_modes : name => mode == "enforce" }

  # Enforce only after the 7-day shadow window, and only with a recorded
  # promotion date at least 7 days after the shadow start.
  edge_promotion_ok = {
    for name, mode in var.edge_rule_modes :
    name => mode == "log" || timecmp(timeadd(var.edge_rule_shadow_started_at[name], "168h"), var.edge_rule_promoted_at[name]) <= 0
  }

  edge_path_set = {
    auth = join(" ", [for p in var.edge_auth_paths : format("%q", p)])
    sms  = join(" ", [for p in var.edge_sms_paths : format("%q", p)])
  }

  edge_country_set = join(" ", [for c in var.edge_auth_allowed_countries : format("%q", c)])

  edge_custom_rules = concat(
    [
      {
        key            = "auth_geo_challenge"
        name           = "auth-geo-challenge"
        expression     = "(http.request.uri.path in {${local.edge_path_set.auth}}) and (cf.threat_score gt ${var.edge_auth_threat_score} or not (ip.geoip.country in {${local.edge_country_set}}))"
        enforce_action = "managed_challenge"
      },
    ],
    length(var.edge_sms_blocked_asns) == 0 ? [] : [
      {
        key            = "sms_asn_block"
        name           = "sms-route-known-bad-asn-block"
        expression     = "(http.request.uri.path in {${local.edge_path_set.sms}}) and (ip.geoip.asnum in {${join(" ", var.edge_sms_blocked_asns)}})"
        enforce_action = "block"
      },
    ],
  )

  edge_rules_gate = alltrue(values(local.edge_promotion_ok))
}

# Custom rules: geo-aware challenge on auth endpoints, and known-bad ASNs on
# SMS-triggering routes.
resource "cloudflare_ruleset" "edge_custom" {
  zone_id = data.cloudflare_zone.public.id
  name    = "lafiya-edge-custom"
  kind    = "zone"
  phase   = "http_request_firewall_custom"

  dynamic "rules" {
    for_each = { for rule in local.edge_custom_rules : rule.key => rule }
    content {
      description = rules.value.name
      expression  = rules.value.expression
      action      = local.edge_enforce[rules.value.key] ? rules.value.enforce_action : "log"
      enabled     = !var.edge_break_glass
    }
  }

  lifecycle {
    precondition {
      condition     = local.edge_rules_gate
      error_message = "An edge rule is set to enforce before its 7-day shadow window, or its edge_rule_promoted_at is missing. See docs/operations/edge-firewall.md."
    }
  }
}

# Rate rules: coarse per-IP ceiling on /card/*. Set well above legitimate
# responder bursts; tune from shadow data before enforcing.
resource "cloudflare_ruleset" "edge_ratelimit" {
  zone_id = data.cloudflare_zone.public.id
  name    = "lafiya-edge-ratelimit"
  kind    = "zone"
  phase   = "http_ratelimit"

  rules {
    description = "card-ip-ceiling"
    expression  = "starts_with(http.request.uri.path, \"/card/\")"
    action      = local.edge_enforce["card_ip_rate_limit"] ? "managed_challenge" : "log"
    enabled     = !var.edge_break_glass

    ratelimit {
      characteristics     = ["ip.src"]
      period              = 60
      requests_per_period = var.edge_card_requests_per_minute
      mitigation_timeout  = 60
    }
  }

  lifecycle {
    precondition {
      condition     = local.edge_rules_gate
      error_message = "An edge rule is set to enforce before its 7-day shadow window, or its edge_rule_promoted_at is missing. See docs/operations/edge-firewall.md."
    }
  }
}

# Managed ruleset. Runs in log mode through a ruleset-level override until it
# is promoted; the override is dropped on promotion.
resource "cloudflare_ruleset" "edge_managed" {
  zone_id = data.cloudflare_zone.public.id
  name    = "lafiya-edge-managed"
  kind    = "zone"
  phase   = "http_request_firewall_managed"

  rules {
    description = "cloudflare-managed-ruleset"
    expression  = "true"
    action      = "execute"
    enabled     = !var.edge_break_glass

    action_parameters {
      id = local.edge_managed_ruleset_id

      dynamic "overrides" {
        for_each = local.edge_enforce["managed_ruleset"] ? [] : [1]
        content {
          action = "log"
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = local.edge_rules_gate
      error_message = "An edge rule is set to enforce before its 7-day shadow window, or its edge_rule_promoted_at is missing. See docs/operations/edge-firewall.md."
    }
  }
}

# Observability: firewall events shipped to the destination the alerts in
# ops/alerts/catalog.json (edge_firewall_match_spike) read from. Off until a
# destination is supplied from CI secrets.
resource "cloudflare_logpush_job" "edge_firewall_events" {
  count = var.edge_logpush_destination == "" ? 0 : 1

  zone_id          = data.cloudflare_zone.public.id
  name             = "lafiya-edge-firewall-events"
  dataset          = "firewall_events"
  destination_conf = var.edge_logpush_destination
  enabled          = true
}
