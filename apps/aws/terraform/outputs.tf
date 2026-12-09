output "public_url" {
  description = "Where the web app and API are served."
  value       = "https://${local.public_host}"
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
  description = "Set as the AWS_DEPLOY_ROLE_ARN repository variable in GitHub."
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
