# CloudFront gives the server HTTPS (including websockets) on its own
# *.cloudfront.net name, or on var.domain_name, whose DNS is either a Route 53
# zone that Terraform manages or another provider (such as Cloudflare) where
# the records in the custom_domain_dns_records output are added by hand.
# Nothing is cached: every
# request goes through a VPC origin to the internal load balancer.
#
# The server builds its OAuth and MCP URLs from the Host header, so the
# viewer's Host is forwarded. axum reads Forwarded and X-Forwarded-Host before
# Host, so those are never passed on: a client cannot pick the host the server
# believes it is serving.

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

resource "aws_cloudfront_origin_request_policy" "server" {
  name    = "${var.name}-server"
  comment = "Every viewer header except the ones that override Host"

  headers_config {
    header_behavior = "allExcept"
    headers {
      items = ["Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Original-Host"]
    }
  }

  cookies_config {
    cookie_behavior = "all"
  }

  query_strings_config {
    query_string_behavior = "all"
  }
}

resource "aws_cloudfront_vpc_origin" "server" {
  vpc_origin_endpoint_config {
    name                   = var.name
    arn                    = aws_lb.server.arn
    http_port              = 80
    https_port             = 443
    origin_protocol_policy = "http-only"

    origin_ssl_protocols {
      items    = ["TLSv1.2"]
      quantity = 1
    }
  }
}

resource "aws_cloudfront_distribution" "site" {
  enabled         = true
  is_ipv6_enabled = true
  comment         = "${var.name} server"
  price_class     = "PriceClass_100"
  aliases         = local.serve_custom_domain ? [var.domain_name] : []
  http_version    = "http2and3"

  origin {
    origin_id   = "server"
    domain_name = aws_lb.server.dns_name

    vpc_origin_config {
      vpc_origin_id            = aws_cloudfront_vpc_origin.server.id
      origin_read_timeout      = var.origin_read_timeout
      origin_keepalive_timeout = 5
    }
  }

  default_cache_behavior {
    target_origin_id         = "server"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    compress                 = true
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = aws_cloudfront_origin_request_policy.server.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = !local.serve_custom_domain
    acm_certificate_arn            = local.serve_custom_domain ? aws_acm_certificate_validation.site[0].certificate_arn : null
    ssl_support_method             = local.serve_custom_domain ? "sni-only" : null
    minimum_protocol_version       = local.serve_custom_domain ? "TLSv1.2_2021" : "TLSv1"
  }
}

resource "aws_acm_certificate" "site" {
  count    = local.use_custom_domain ? 1 : 0
  provider = aws.us_east_1

  domain_name       = var.domain_name
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "certificate_validation" {
  # Keyed by the domain, which is known at plan time; the record itself is
  # only known once ACM has issued the request.
  for_each = local.use_custom_domain && local.dns_in_route53 ? toset([var.domain_name]) : toset([])

  zone_id         = var.route53_zone_id
  name            = one([for option in aws_acm_certificate.site[0].domain_validation_options : option.resource_record_name if option.domain_name == each.key])
  type            = one([for option in aws_acm_certificate.site[0].domain_validation_options : option.resource_record_type if option.domain_name == each.key])
  records         = [one([for option in aws_acm_certificate.site[0].domain_validation_options : option.resource_record_value if option.domain_name == each.key])]
  ttl             = 300
  allow_overwrite = true
}

# With DNS elsewhere, this waits for the validation record that
# custom_domain_dns_records lists, so it only exists once domain_dns_ready is
# set.
resource "aws_acm_certificate_validation" "site" {
  count    = local.serve_custom_domain ? 1 : 0
  provider = aws.us_east_1

  certificate_arn         = aws_acm_certificate.site[0].arn
  validation_record_fqdns = local.dns_in_route53 ? [for record in aws_route53_record.certificate_validation : record.fqdn] : null
}

resource "aws_route53_record" "site" {
  for_each = local.use_custom_domain && local.dns_in_route53 ? toset(["A", "AAAA"]) : toset([])

  zone_id = var.route53_zone_id
  name    = var.domain_name
  type    = each.key

  alias {
    name                   = aws_cloudfront_distribution.site.domain_name
    zone_id                = aws_cloudfront_distribution.site.hosted_zone_id
    evaluate_target_health = false
  }
}
