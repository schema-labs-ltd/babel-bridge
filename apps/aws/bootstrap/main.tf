# The one-time setup that lets GitHub Actions run everything else: the S3
# bucket for the main stack's Terraform state, and the two roles the
# Terraform workflow (.github/workflows/terraform.yml) assumes through
# GitHub's OIDC, so no AWS keys are stored anywhere.
#
#   babel-bridge-github-terraform       main branch only; applies the stack
#   babel-bridge-github-terraform-plan  pull requests; read-only, for plans
#
# Run it once per account with your own AWS access, for example from AWS
# CloudShell (README.md, "Deploy on AWS"). Its state is local
# (terraform.tfstate here, git-ignored); if it is lost, `terraform import`
# brings the bucket and roles back under management.

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "name" {
  type    = string
  default = "babel-bridge"
}

variable "github_repository" {
  description = "owner/name of the repository whose workflows may run Terraform."
  type        = string
  default     = "schema-labs-ltd/babel-bridge"
}

variable "github_repository_ids" {
  description = "The same repository in GitHub's immutable OIDC subject form (owner@owner-id/name@repo-id), which some organisations' tokens use."
  type        = string
  default     = "schema-labs-ltd@262793818/babel-bridge@1138257735"
}

variable "region" {
  type    = string
  default = "eu-west-2"
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project   = var.name
      ManagedBy = "terraform"
    }
  }
}

data "aws_caller_identity" "current" {}

resource "aws_s3_bucket" "state" {
  bucket = "${var.name}-tfstate-${data.aws_caller_identity.current.account_id}"

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    id     = "old-versions"
    status = "Enabled"
    filter {}

    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }
}

resource "aws_s3_bucket_policy" "state" {
  bucket = aws_s3_bucket.state.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.state.arn, "${aws_s3_bucket.state.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# The account's GitHub OIDC provider already exists (other projects use it).
data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  github_subjects = ["repo:${var.github_repository}", "repo:${var.github_repository_ids}"]
}

resource "aws_iam_role" "terraform" {
  name                 = "${var.name}-github-terraform"
  description          = "GitHub Actions applies apps/aws Terraform from main"
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [for subject in local.github_subjects : "${subject}:ref:refs/heads/main"]
        }
      }
    }]
  })
}

# The stack creates IAM roles, networks, CloudFront and more, so applying it
# needs broad rights. Only workflow runs on main can assume this role.
resource "aws_iam_role_policy_attachment" "terraform" {
  role       = aws_iam_role.terraform.name
  policy_arn = "arn:aws:iam::aws:policy/AdministratorAccess"
}

resource "aws_iam_role" "terraform_plan" {
  name                 = "${var.name}-github-terraform-plan"
  description          = "GitHub Actions plans apps/aws Terraform on pull requests"
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [for subject in local.github_subjects : "${subject}:pull_request"]
        }
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "terraform_plan" {
  role       = aws_iam_role.terraform_plan.name
  policy_arn = "arn:aws:iam::aws:policy/ReadOnlyAccess"
}

output "state_bucket" {
  description = "Pass to the main stack: terraform init -backend-config=\"bucket=<this>\""
  value       = aws_s3_bucket.state.bucket
}
