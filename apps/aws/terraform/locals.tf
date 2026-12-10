locals {
  # SSM Parameter Store paths. The operator puts the server's secrets under
  # env/; Terraform writes deploy/ for the GitHub workflow.
  parameter_prefix = "/${var.name}/production"
  env_path         = "${local.parameter_prefix}/env"
  deploy_path      = "${local.parameter_prefix}/deploy"
  image_tag_param  = "${local.deploy_path}/image-tag"

  # The variables the server may receive from env/, the same list the
  # Cloudflare Worker passed through. Anything else under env/ is ignored.
  server_env_allowlist = [
    "WA_PASSWORD",
    "OPENAI_API_KEY",
    "WA_DEFAULT_LANGUAGE",
    "WA_OPENAI_DETECTION_MODEL",
    "WA_OPENAI_TRANSLATION_MODEL",
    "WA_OPENAI_HIGH_END_MODEL",
    "WA_VERBOSE",
    "APNS_KEY_ID",
    "APNS_TEAM_ID",
    "APNS_BUNDLE_ID",
    "APNS_PRIVATE_KEY_BASE64",
  ]

  server_port       = 3000
  data_mount_point  = "/srv/${var.name}"
  log_group_name    = "/${var.name}/production/server"
  use_custom_domain = var.domain_name != ""
  dns_in_route53    = var.route53_zone_id != ""
  # Without Route 53, CloudFront takes the domain only once its records exist.
  serve_custom_domain = local.use_custom_domain && (local.dns_in_route53 || var.domain_dns_ready)
  public_host         = local.serve_custom_domain ? var.domain_name : aws_cloudfront_distribution.site.domain_name
}
