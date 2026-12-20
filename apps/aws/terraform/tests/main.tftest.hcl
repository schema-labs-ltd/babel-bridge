# Plans and applies the stack against mocked providers (nothing is created), so it runs in CI without AWS
# credentials: npx nx test aws.

mock_provider "aws" {
  # Resources whose ARNs other resources validate.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_ssm_document" {
    defaults = { arn = "arn:aws:ssm:eu-west-2:123456789012:document/babel-bridge-restart" }
  }
  mock_resource "aws_instance" {
    defaults = { arn = "arn:aws:ec2:eu-west-2:123456789012:instance/i-0123456789abcdef0", id = "i-0123456789abcdef0" }
  }
  mock_resource "aws_ssm_parameter" {
    defaults = { arn = "arn:aws:ssm:eu-west-2:123456789012:parameter/babel-bridge/production/deploy/image-tag" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-west-2:123456789012:log-group:/babel-bridge/production/server" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::babel-bridge-transfer-123456789012" }
  }
  mock_resource "aws_lb" {
    defaults = {
      arn      = "arn:aws:elasticloadbalancing:eu-west-2:123456789012:loadbalancer/app/babel-bridge/0123456789abcdef"
      dns_name = "internal-babel-bridge-123.eu-west-2.elb.amazonaws.com"
    }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:eu-west-2:123456789012:targetgroup/babel-bridge/0123456789abcdef" }
  }
  mock_resource "aws_ebs_volume" {
    defaults = { id = "vol-0123456789abcdef0" }
  }

  override_data {
    target = data.aws_caller_identity.current
    values = { account_id = "123456789012" }
  }
  override_data {
    target = data.aws_availability_zones.available
    values = { names = ["eu-west-2a", "eu-west-2b", "eu-west-2c"] }
  }
  override_data {
    target = data.aws_ssm_parameter.al2023
    values = { value = "ami-0123456789abcdef0" }
  }
  override_data {
    target = data.aws_ec2_managed_prefix_list.cloudfront
    values = { id = "pl-93a247fa" }
  }
  override_data {
    target = data.aws_iam_openid_connect_provider.github
    values = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  override_resource {
    target = aws_ecr_repository.server
    values = {
      arn            = "arn:aws:ecr:eu-west-2:123456789012:repository/babel-bridge"
      repository_url = "123456789012.dkr.ecr.eu-west-2.amazonaws.com/babel-bridge"
    }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
}

run "serves_on_cloudfront_without_a_domain" {
  command = apply

  assert {
    condition     = length(aws_cloudfront_distribution.site.aliases) == 0
    error_message = "No alias without a custom domain."
  }

  assert {
    condition     = length(aws_acm_certificate.site) == 0 && length(aws_route53_record.site) == 0
    error_message = "No certificate or DNS records without a custom domain."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.site.default_cache_behavior).viewer_protocol_policy == "redirect-to-https"
    error_message = "Viewers must be sent to HTTPS."
  }
}

run "only_cloudfront_reaches_the_server" {
  command = apply

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.load_balancer_from_cloudfront.prefix_list_id == "pl-93a247fa"
      && aws_vpc_security_group_ingress_rule.load_balancer_from_cloudfront.cidr_ipv4 == null
    )
    error_message = "Only CloudFront reaches the load balancer."
  }

  assert {
    condition     = aws_lb.server.internal && alltrue([for subnet in aws_lb.server.subnets : contains(aws_subnet.private[*].id, subnet)])
    error_message = "The load balancer is internal, in the private subnets."
  }

  assert {
    condition     = length([for route in aws_route_table.private.route : route if route.gateway_id != null && route.gateway_id != ""]) == 0
    error_message = "The private subnets have no route to the internet."
  }

  assert {
    condition = (
      aws_vpc_security_group_ingress_rule.server_from_load_balancer.referenced_security_group_id == aws_security_group.load_balancer.id
      && aws_vpc_security_group_ingress_rule.server_from_load_balancer.from_port == 3000
    )
    error_message = "The server takes inbound traffic from the load balancer only."
  }

  assert {
    condition     = one(aws_cloudfront_distribution.site.origin).vpc_origin_config[0].vpc_origin_id == aws_cloudfront_vpc_origin.server.id
    error_message = "CloudFront reaches the server through the VPC origin."
  }

  assert {
    condition     = one(aws_instance.server.metadata_options).http_tokens == "required"
    error_message = "IMDSv2 must be required."
  }
}

run "clients_cannot_override_the_host" {
  command = apply

  assert {
    condition = (
      one(aws_cloudfront_origin_request_policy.server.headers_config).header_behavior == "allExcept"
      && length(setintersection(
        toset(one(one(aws_cloudfront_origin_request_policy.server.headers_config).headers).items),
        toset(["Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto"])
      )) == 3
    )
    error_message = "Forwarded, X-Forwarded-Host and X-Forwarded-Proto never reach the server."
  }
}

run "keeps_data_on_an_encrypted_volume_with_snapshots" {
  command = apply

  assert {
    condition     = aws_ebs_volume.data.encrypted && aws_ebs_volume.data.type == "gp3"
    error_message = "The data volume must be encrypted gp3."
  }

  assert {
    condition     = aws_ebs_volume.data.availability_zone == aws_subnet.public.availability_zone
    error_message = "The data volume must be in the instance's zone."
  }

  assert {
    condition     = one(one(aws_dlm_lifecycle_policy.data.policy_details).schedule).retain_rule[0].count == 14
    error_message = "Daily snapshots are kept for 14 days by default."
  }

  assert {
    condition     = strcontains(aws_instance.server.user_data, "nvme-Amazon_Elastic_Block_Store_") && strcontains(aws_instance.server.user_data, "/srv/babel-bridge")
    error_message = "The boot script mounts the data volume."
  }
}

run "only_main_can_deploy_and_only_restart" {
  command = apply

  assert {
    condition = (
      alltrue([
        for subject in jsondecode(aws_iam_role.github_deploy.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] :
        endswith(subject, ":ref:refs/heads/main")
      ])
    )
    error_message = "Only the main branch may assume the deploy role."
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(aws_iam_role_policy.github_deploy.policy).Statement :
      statement.Sid != "RestartServer" || !contains(flatten([statement.Resource]), "arn:aws:ssm:eu-west-2::document/AWS-RunShellScript")
    ])
    error_message = "The deploy role must not run arbitrary shell commands."
  }
}

run "only_allowlisted_settings_reach_the_server" {
  command = apply

  assert {
    condition     = strcontains(aws_instance.server.user_data, "ENV_ALLOWLIST=\"WA_PASSWORD OPENAI_API_KEY")
    error_message = "The boot script carries the settings allow-list."
  }

  assert {
    condition = (
      length(aws_ssm_parameter.server_env) == 11
      && alltrue([for parameter in aws_ssm_parameter.server_env : parameter.type == "SecureString" && parameter.value == "unset"])
    )
    error_message = "Every server setting starts as an unset SecureString, filled in in the console."
  }

  assert {
    condition     = !strcontains(aws_instance.server.user_data, "WA_BACKUP_URL")
    error_message = "The Cloudflare backup gateway is gone."
  }

  assert {
    condition = strcontains(
      join("\n", yamldecode(aws_ssm_document.restart.content).mainSteps[0].inputs.runCommand),
      "timeout -k 2s 5s docker exec -i ${var.name} sh -s <<'CHECK_PUSH' || echo apns=unknown\n${trimspace(file("${path.module}/../scripts/check-push.sh"))}\nCHECK_PUSH\n"
    )
    error_message = "The restart must check push in the container, without expanding credentials on the host."
  }
}

run "serves_on_a_custom_domain" {
  command = apply

  variables {
    domain_name     = "chat.example.com"
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
  }

  override_resource {
    target = aws_acm_certificate.site[0]
    values = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
      domain_validation_options = [{
        domain_name           = "chat.example.com"
        resource_record_name  = "_abc.chat.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }

  override_resource {
    target = aws_acm_certificate_validation.site[0]
    values = { certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000" }
  }

  assert {
    condition     = contains(aws_cloudfront_distribution.site.aliases, "chat.example.com") && length(aws_cloudfront_distribution.site.aliases) == 1
    error_message = "The custom domain is an alias of the distribution."
  }

  assert {
    condition     = length(aws_route53_record.site) == 2
    error_message = "A and AAAA records point the domain at CloudFront."
  }

  assert {
    condition     = output.public_url == "https://chat.example.com"
    error_message = "The public URL uses the custom domain."
  }
}

run "lists_the_records_for_dns_outside_route53" {
  command = apply

  variables {
    domain_name = "chat.example.com"
  }

  override_resource {
    target = aws_acm_certificate.site[0]
    values = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
      domain_validation_options = [{
        domain_name           = "chat.example.com"
        resource_record_name  = "_abc.chat.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }

  assert {
    condition     = length(aws_acm_certificate_validation.site) == 0 && length(aws_route53_record.certificate_validation) == 0 && length(aws_route53_record.site) == 0
    error_message = "Nothing waits on or writes DNS that Terraform does not manage."
  }

  assert {
    condition     = length(aws_cloudfront_distribution.site.aliases) == 0
    error_message = "CloudFront keeps its own name until the records exist."
  }

  assert {
    condition     = output.public_url == "https://${aws_cloudfront_distribution.site.domain_name}"
    error_message = "The public URL stays on CloudFront until the records exist."
  }

  assert {
    condition = jsonencode(output.custom_domain_dns_records) == jsonencode([
      { name = "_abc.chat.example.com.", type = "CNAME", value = "_def.acm-validations.aws." },
      { name = "chat.example.com.", type = "CNAME", value = "${aws_cloudfront_distribution.site.domain_name}." },
    ])
    error_message = "The output lists the validation record and the domain's CNAME."
  }
}

run "serves_a_domain_outside_route53_once_its_records_exist" {
  command = apply

  variables {
    domain_name      = "chat.example.com"
    domain_dns_ready = true
  }

  override_resource {
    target = aws_acm_certificate.site[0]
    values = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
      domain_validation_options = [{
        domain_name           = "chat.example.com"
        resource_record_name  = "_abc.chat.example.com."
        resource_record_type  = "CNAME"
        resource_record_value = "_def.acm-validations.aws."
      }]
    }
  }

  override_resource {
    target = aws_acm_certificate_validation.site[0]
    values = { certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000" }
  }

  assert {
    condition     = aws_cloudfront_distribution.site.aliases == toset(["chat.example.com"])
    error_message = "The custom domain is an alias of the distribution."
  }

  assert {
    condition     = output.public_url == "https://chat.example.com"
    error_message = "The public URL uses the custom domain."
  }
}

run "rejects_a_malformed_zone_id" {
  command = plan

  variables {
    route53_zone_id = "example.com"
  }

  expect_failures = [var.route53_zone_id]
}
