# Production settings, passed with -var-file by .github/workflows/terraform.yml.
# vult.uk's DNS is in Cloudflare: its records are added by hand from the
# custom_domain_dns_records output, then domain_dns_ready is set.
domain_name      = "ch.vult.uk"
domain_dns_ready = false
