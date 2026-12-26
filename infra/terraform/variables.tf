variable "environment" {
  description = "Deployment identity: preview, staging, pilot, production or mainnet."
  type        = string

  validation {
    condition     = contains(["preview", "staging", "pilot", "production", "mainnet"], var.environment)
    error_message = "environment must be one of preview, staging, pilot, production, mainnet."
  }
}

variable "vercel_team_id" {
  description = "Vercel team that owns the project."
  type        = string
}

variable "vercel_project_name" {
  description = "Vercel project name."
  type        = string
  default     = "lafiya-web"
}

variable "vercel_git_repo" {
  description = "GitHub repository connected to the Vercel project."
  type        = string
  default     = "Lafiya-xyz/Lafiya-web"
}

variable "vercel_production_domain" {
  description = "Primary production domain served by Vercel."
  type        = string
  default     = "lafiya.xyz"
}

variable "supabase_organization_id" {
  description = "Supabase organization that owns the project."
  type        = string
}

variable "supabase_project_name" {
  description = "Supabase project name."
  type        = string
}

variable "supabase_region" {
  description = "Supabase project region."
  type        = string
  default     = "eu-central-1"
}

variable "supabase_db_password" {
  description = "Database password for the Supabase project. Supplied from CI secrets."
  type        = string
  sensitive   = true
}

variable "sentry_organization" {
  description = "Sentry organization slug."
  type        = string
}

variable "sentry_project_name" {
  description = "Sentry project slug."
  type        = string
  default     = "lafiya-web"
}

variable "sentry_team" {
  description = "Sentry team that owns the project."
  type        = string
  default     = "lafiya"
}

variable "sentry_platform" {
  description = "Sentry project platform."
  type        = string
  default     = "javascript-nextjs"
}

variable "dns_zone_name" {
  description = "Cloudflare zone (apex domain) that hosts the public DNS records."
  type        = string
  default     = "lafiya.xyz"
}

variable "dns_short_link_domain" {
  description = "Short-link host used by /r/<code> (see docs/adr-004-short-link-domain.md)."
  type        = string
  default     = "lafiya.link"
}

variable "dns_secondary_provider" {
  description = "Secondary authoritative DNS provider for the card and short-link zones (issue #1079)."
  type        = string
  default     = "dnsimple"
}

variable "dns_secondary_nameservers" {
  description = "Nameservers advertised by the secondary DNS provider."
  type        = list(string)
  default     = ["ns1.dnsimple.com", "ns2.dnsimple.com"]
}

variable "dns_primary_nameservers" {
  description = "Nameservers advertised by the primary (Cloudflare) DNS provider."
  type        = list(string)
  default     = ["ns1.cloudflare.com", "ns2.cloudflare.com"]
}

variable "dns_vercel_cname_target" {
  description = "CNAME target Vercel assigns to the project."
  type        = string
  default     = "cname.vercel-dns.com"
}

variable "dns_vercel_a_record" {
  description = "A record target Vercel assigns to the apex domain."
  type        = string
  default     = "76.76.21.21"
}

variable "dns_vercel_txt_verification" {
  description = "TXT verification value Vercel requires for the apex domain."
  type        = string
  sensitive   = true
}

variable "dns_spf_record" {
  description = "SPF policy for the sending domain (see docs/operations/email-deliverability.md)."
  type        = string
  default     = "v=spf1 include:amazonses.com -all"
}

variable "dns_dmarc_policy" {
  description = "DMARC policy for the sending domain."
  type        = string
  default     = "v=DMARC1; p=quarantine; rua=mailto:dmarc@lafiya.xyz"
}

variable "app_env" {
  description = "Non-secret application variables per Vercel target. Keys must exist in lib/env.ts or lib/runtime-config.ts."
  type        = map(map(string))
  default     = {}
}

variable "app_secrets" {
  description = "Secret application variables per Vercel target. Values come from CI secrets; never commit them."
  type        = map(map(string))
  sensitive   = true
  default     = {}
}

# ---------------------------------------------------------------------------
# Edge firewall (issue #1042). See infra/terraform/edge-firewall.tf and
# docs/operations/edge-firewall.md.
# ---------------------------------------------------------------------------

variable "edge_rule_modes" {
  description = "Rollout mode per edge rule: log (shadow) or enforce. Promote to enforce only after 7 days of shadow data."
  type        = map(string)
  default = {
    auth_geo_challenge = "log"
    card_ip_rate_limit = "log"
    sms_asn_block      = "log"
    managed_ruleset    = "log"
  }

  validation {
    condition     = alltrue([for mode in values(var.edge_rule_modes) : contains(["log", "enforce"], mode)])
    error_message = "Each edge_rule_modes value must be log or enforce."
  }
}

variable "edge_rule_shadow_started_at" {
  description = "RFC 3339 time each rule first ran in log mode, keyed like edge_rule_modes. Epoch means not started."
  type        = map(string)
  default = {
    auth_geo_challenge = "1970-01-01T00:00:00Z"
    card_ip_rate_limit = "1970-01-01T00:00:00Z"
    sms_asn_block      = "1970-01-01T00:00:00Z"
    managed_ruleset    = "1970-01-01T00:00:00Z"
  }
}

variable "edge_rule_promoted_at" {
  description = "RFC 3339 time a reviewer approved promoting each rule to enforce, keyed like edge_rule_modes. Must be at least 7 days after the shadow start."
  type        = map(string)
  default = {
    auth_geo_challenge = "1970-01-01T00:00:00Z"
    card_ip_rate_limit = "1970-01-01T00:00:00Z"
    sms_asn_block      = "1970-01-01T00:00:00Z"
    managed_ruleset    = "1970-01-01T00:00:00Z"
  }
}

variable "edge_break_glass" {
  description = "Incident kill switch: true disables every edge firewall rule on apply. See the break-glass section of docs/operations/edge-firewall.md."
  type        = bool
  default     = false
}

variable "edge_auth_paths" {
  description = "Auth endpoints that receive the geo-aware challenge."
  type        = list(string)
  default     = ["/signin", "/signup"]
}

variable "edge_auth_allowed_countries" {
  description = "ISO 3166-1 alpha-2 countries that skip the auth challenge (unless the threat score is high). Confirm the list with product before enforcing."
  type        = list(string)
  default     = ["NG", "GB", "US"]
}

variable "edge_auth_threat_score" {
  description = "Cloudflare threat score above which auth requests are challenged regardless of country."
  type        = number
  default     = 14
}

variable "edge_sms_paths" {
  description = "Routes that trigger an SMS (phone OTP) and receive the known-bad ASN block."
  type        = list(string)
  default     = ["/signin", "/signup"]
}

variable "edge_sms_blocked_asns" {
  description = "Known-bad autonomous system numbers blocked on SMS-triggering routes. Empty disables the rule."
  type        = list(number)
  default     = []
}

variable "edge_card_requests_per_minute" {
  description = "Per-IP ceiling on /card/* per 60 seconds. Keep well above legitimate responder bursts; tune from shadow data."
  type        = number
  default     = 300
}

variable "edge_logpush_destination" {
  description = "Logpush destination URL for firewall_events (includes credentials). Supplied from CI secrets; empty disables the job."
  type        = string
  sensitive   = true
  default     = ""
}
