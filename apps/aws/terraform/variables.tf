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

variable "instance_type" {
  description = "EC2 instance type. The image is built for x86_64, so use an x86 type. t3.medium has 2 vCPUs and 4 GiB, like the old Cloudflare standard-1."
  type        = string
  default     = "t3.medium"
}

variable "ami_id" {
  description = "AMI to launch. Empty uses the latest Amazon Linux 2023 x86_64 at the time the instance is first created; later AMI releases do not replace the instance."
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
  description = "Route 53 hosted zone that holds domain_name. Required when domain_name is set."
  type        = string
  default     = ""

  validation {
    condition     = var.route53_zone_id == "" || can(regex("^Z[A-Z0-9]+$", var.route53_zone_id))
    error_message = "route53_zone_id must be a Route 53 hosted zone id, such as Z0123456789ABCDEFGHIJ."
  }
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.42.0.0/16"
}
