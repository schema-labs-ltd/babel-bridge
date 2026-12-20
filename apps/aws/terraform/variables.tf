variable "name" {
  description = "Prefix for every resource name."
  type        = string
  default     = "babel-bridge"
}

variable "region" {
  description = "AWS region for everything except the CloudFront certificate."
  type        = string
  default     = "eu-west-2"
}

variable "github_repository" {
  description = "owner/name of the repository whose main branch may deploy."
  type        = string
  default     = "schema-labs-ltd/babel-bridge"
}

variable "github_repository_ids" {
  description = "The same repository in GitHub's immutable OIDC subject form (owner@owner-id/name@repo-id), which some organisations' tokens use."
  type        = string
  default     = "schema-labs-ltd@262793818/babel-bridge@1138257735"
}

variable "instance_type" {
  description = "EC2 instance type. The image is built for x86_64, so use an x86 type. c7i-flex.large has 2 vCPUs and 4 GiB, like the old Cloudflare standard-1, and is one of the types an AWS Free plan account may launch. On a paid plan, t3.medium has the same size for less."
  type        = string
  default     = "c7i-flex.large"
}

variable "ami_id" {
  description = "AMI to launch. Empty uses the latest Amazon Linux 2023 x86_64. Only used when the instance is created or replaced (terraform apply -replace=aws_instance.server)."
  type        = string
  default     = ""
}

variable "data_volume_size_gb" {
  description = "Size of the EBS volume that holds /data (WhatsApp session, chats, media)."
  type        = number
  default     = 20
}

variable "snapshot_retention_days" {
  description = "How many daily snapshots of the data volume to keep."
  type        = number
  default     = 14
}

variable "log_retention_days" {
  description = "How long CloudWatch keeps the server's logs."
  type        = number
  default     = 30
}

variable "domain_name" {
  description = "Optional custom domain, such as chat.example.com. Empty serves the site on the CloudFront domain only."
  type        = string
  default     = ""
}

variable "route53_zone_id" {
  description = "Route 53 hosted zone that holds domain_name. Empty when its DNS is elsewhere: add the custom_domain_dns_records output there, then set domain_dns_ready."
  type        = string
  default     = ""

  validation {
    condition     = var.route53_zone_id == "" || can(regex("^Z[A-Z0-9]+$", var.route53_zone_id))
    error_message = "route53_zone_id must be a Route 53 hosted zone id, such as Z0123456789ABCDEFGHIJ."
  }
}

variable "domain_dns_ready" {
  description = "For a domain_name outside Route 53: true once the custom_domain_dns_records are in its DNS, so the certificate validates and CloudFront serves the domain."
  type        = bool
  default     = false
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.42.0.0/16"
}

variable "origin_read_timeout" {
  description = "Seconds CloudFront waits for each part of a response. Above 60 needs a raised 'Response timeout per origin' quota; ChatGPT-plan AI requests can take 90 seconds, so 180 is recommended once the quota allows it."
  type        = number
  default     = 60

  validation {
    condition     = var.origin_read_timeout >= 1 && var.origin_read_timeout <= 180
    error_message = "origin_read_timeout must be between 1 and 180 seconds."
  }
}
