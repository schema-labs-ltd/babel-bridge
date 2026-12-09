# One always-on instance runs the server image under systemd. WhatsApp allows
# one session per linked device, so there is never more than one.

data "aws_ssm_parameter" "al2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

resource "aws_cloudwatch_log_group" "server" {
  name              = local.log_group_name
  retention_in_days = var.log_retention_days
}

resource "aws_instance" "server" {
  ami                         = var.ami_id != "" ? var.ami_id : nonsensitive(data.aws_ssm_parameter.al2023.value)
  instance_type               = var.instance_type
  subnet_id                   = aws_subnet.public.id
  vpc_security_group_ids      = [aws_security_group.server.id]
  iam_instance_profile        = aws_iam_instance_profile.server.name
  associate_public_ip_address = true
  user_data_replace_on_change = true

  user_data = templatefile("${path.module}/templates/user-data.sh.tftpl", {
    name             = var.name
    region           = var.region
    data_volume_id   = aws_ebs_volume.data.id
    mount_point      = local.data_mount_point
    env_path         = local.env_path
    image_tag_param  = local.image_tag_param
    image_repository = aws_ecr_repository.server.repository_url
    log_group        = aws_cloudwatch_log_group.server.name
    server_port      = local.server_port
    env_allowlist    = join(" ", local.server_env_allowlist)
    mount_script     = file("${path.module}/../scripts/mount-data.sh")
    run_script       = file("${path.module}/../scripts/run-server.sh")
  })

  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
    http_endpoint               = "enabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 30
    encrypted             = true
    delete_on_termination = true
  }

  # The CPU credits of a t3 run out under sustained load; unlimited keeps
  # voice-note transcoding from stalling, at a small cost only when used.
  credit_specification {
    cpu_credits = "unlimited"
  }

  tags = { Name = var.name }

  lifecycle {
    # A new Amazon Linux release should not replace the running server.
    # Set ami_id, or taint the instance, to move to a newer AMI.
    ignore_changes = [ami]
  }
}

# A fixed public address, so CloudFront's origin name never changes.
resource "aws_eip" "server" {
  domain = "vpc"
  tags   = { Name = var.name }
}

resource "aws_eip_association" "server" {
  instance_id   = aws_instance.server.id
  allocation_id = aws_eip.server.id
}

# Restarts the instance on new hardware if AWS's own checks fail.
resource "aws_cloudwatch_metric_alarm" "system_recover" {
  alarm_name          = "${var.name}-system-recover"
  alarm_description   = "Recover the ${var.name} instance when the system status check fails"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.server.id }
  alarm_actions       = ["arn:aws:automate:${var.region}:ec2:recover"]
}

resource "aws_cloudwatch_metric_alarm" "instance_reboot" {
  alarm_name          = "${var.name}-instance-reboot"
  alarm_description   = "Reboot the ${var.name} instance when its own status check fails"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_Instance"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions          = { InstanceId = aws_instance.server.id }
  alarm_actions       = ["arn:aws:automate:${var.region}:ec2:reboot"]
}

resource "aws_ecr_repository" "server" {
  name                 = var.name
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "server" {
  repository = aws_ecr_repository.server.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the 30 newest images, for rollbacks"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 30
      }
      action = { type = "expire" }
    }]
  })
}
