output "public_url" {
  description = "Where the web app and API are served."
  value       = "https://${local.public_host}"
}

output "custom_domain_dns_records" {
  description = "For a domain_name outside Route 53: the DNS-only records to add (certificate validation, then the domain itself)."
  value = local.use_custom_domain && !local.dns_in_route53 ? concat(
    [for option in aws_acm_certificate.site[0].domain_validation_options : {
      name  = option.resource_record_name
      type  = option.resource_record_type
      value = option.resource_record_value
    }],
    [{ name = "${var.domain_name}.", type = "CNAME", value = "${aws_cloudfront_distribution.site.domain_name}." }],
  ) : []
}

output "cloudfront_domain" {
  description = "The distribution's own domain, which always works."
  value       = aws_cloudfront_distribution.site.domain_name
}

output "instance_id" {
  description = "For Session Manager: aws ssm start-session --target <id>."
  value       = aws_instance.server.id
}

output "data_volume_id" {
  description = "The EBS volume that holds /data."
  value       = aws_ebs_volume.data.id
}

output "ecr_repository_url" {
  value = aws_ecr_repository.server.repository_url
}

output "github_deploy_role_arn" {
  description = "The role the Deploy workflow assumes."
  value       = aws_iam_role.github_deploy.arn
}

output "transfer_bucket" {
  description = "Bucket scripts/restore-data.sh uploads archives to."
  value       = aws_s3_bucket.transfer.bucket
}

output "server_settings_path" {
  description = "Put the server's secrets here as SecureString parameters."
  value       = local.env_path
}

output "log_group" {
  value = aws_cloudwatch_log_group.server.name
}
