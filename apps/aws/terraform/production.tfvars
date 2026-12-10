# Production settings, passed with -var-file by .github/workflows/terraform.yml.
# vult.uk's DNS is in Cloudflare: its records are added by hand from the
# custom_domain_dns_records output, then domain_dns_ready is set (both are in
# Cloudflare as DNS-only CNAMEs since 2026-12-10).
domain_name      = "ch.vult.uk"
domain_dns_ready = true
