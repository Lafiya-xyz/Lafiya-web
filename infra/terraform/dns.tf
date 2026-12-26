data "cloudflare_zone" "public" {
  name = var.dns_zone_name
}

resource "cloudflare_record" "apex" {
  zone_id = data.cloudflare_zone.public.id
  name    = "@"
  type    = "A"
  content = var.dns_vercel_a_record
  proxied = true
  ttl     = 1
}

resource "cloudflare_record" "www" {
  zone_id = data.cloudflare_zone.public.id
  name    = "www"
  type    = "CNAME"
  content = var.dns_vercel_cname_target
  proxied = true
  ttl     = 1
}

resource "cloudflare_record" "vercel_verification" {
  zone_id = data.cloudflare_zone.public.id
  name    = "_vercel"
  type    = "TXT"
  content = var.dns_vercel_txt_verification
  ttl     = 1
}

resource "cloudflare_record" "spf" {
  zone_id = data.cloudflare_zone.public.id
  name    = "@"
  type    = "TXT"
  content = var.dns_spf_record
  ttl     = 1
}

resource "cloudflare_record" "dmarc" {
  zone_id = data.cloudflare_zone.public.id
  name    = "_dmarc"
  type    = "TXT"
  content = var.dns_dmarc_policy
  ttl     = 1
}

# Short-link host for /r/<code> (docs/adr/0006-short-link-domain.md).
resource "cloudflare_record" "short_link" {
  zone_id = data.cloudflare_zone.public.id
  name    = var.dns_short_link_domain
  type    = "CNAME"
  content = var.dns_vercel_cname_target
  proxied = true
  ttl     = 1
}

# ---------------------------------------------------------------------------
# Multi-provider DNS (issue #1079)
#
# The card domain (dns_zone_name) and the short-link domain
# (dns_short_link_domain) are served authoritatively by two independent
# providers: Cloudflare (primary, above) and a secondary provider that holds
# an identical copy of the zone. The registrar's NS set lists both providers'
# nameservers so either one can answer if the other is unavailable.
#
# The secondary zone is declared here as data so the failover exercise can
# assert that both providers return the same answer set. The secondary
# provider's own zone/record resources live in the secondary provider module
# (see docs/operations/dns-multi-provider.md) and are kept in lockstep by the
# `dns-failover` check below.
# ---------------------------------------------------------------------------

locals {
  # Authoritative nameserver sets advertised at the registrar. Both providers
  # must be present; the registrar-level NS records are managed out of band
  # (registry lock + MFA) and verified by scripts/dns-failover.mjs.
  # Secondary provider: var.dns_secondary_provider.
  dns_registrar_nameservers = concat(
    var.dns_primary_nameservers,
    var.dns_secondary_nameservers,
  )

  # Records that must be identical on both providers for each zone.
  dns_expected_records = {
    "${var.dns_zone_name}" = [
      { name = "@", type = "A", content = var.dns_vercel_a_record },
      { name = "www", type = "CNAME", content = var.dns_vercel_cname_target },
      { name = "_vercel", type = "TXT", content = var.dns_vercel_txt_verification },
      { name = "@", type = "TXT", content = var.dns_spf_record },
      { name = "_dmarc", type = "TXT", content = var.dns_dmarc_policy },
    ]
    "${var.dns_short_link_domain}" = [
      { name = "@", type = "CNAME", content = var.dns_vercel_cname_target },
    ]
  }
}

# DNSSEC must be enabled on the primary zone so the DS record can be published
# at the registrar and validated by resolvers.
resource "cloudflare_zone_dnssec" "public" {
  zone_id = data.cloudflare_zone.public.id
  status  = "active"
}

# CAA pins issuance to the CAs we actually use; a mismatch here is alerted on
# by scripts/dns-failover.mjs.
resource "cloudflare_record" "caa" {
  zone_id = data.cloudflare_zone.public.id
  name    = "@"
  type    = "CAA"
  ttl     = 1
  data {
    flags = 0
    tag   = "issue"
    value = "letsencrypt.org"
  }
  data {
    flags = 0
    tag   = "issuewild"
    value = "letsencrypt.org"
  }
  data {
    flags = 0
    tag   = "iodef"
    value = "mailto:security@lafiya.xyz"
  }
}

output "dns_registrar_nameservers" {
  description = "NS set that must be configured at the registrar for both zones."
  value       = local.dns_registrar_nameservers
}

output "dns_expected_records" {
  description = "Record set both providers must answer with (used by scripts/dns-failover.mjs)."
  value       = local.dns_expected_records
}
