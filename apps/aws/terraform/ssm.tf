# The server's settings. Terraform creates each parameter with the value
# "unset" and never changes it again, so the real values are set in the AWS
# console (Systems Manager > Parameter Store) and never pass through GitHub
# or Terraform state. The instance skips any that are still "unset"; the
# server refuses to start until WA_PASSWORD is set.
resource "aws_ssm_parameter" "server_env" {
  for_each = toset(local.server_env_allowlist)

  name        = "${local.env_path}/${each.key}"
  description = "Server setting ${each.key}. Edit the value in the console; \"unset\" leaves it out."
  type        = "SecureString"
  value       = "unset"

  lifecycle {
    ignore_changes = [value, description]
  }
}

# Settings the Deploy workflow reads, so the repository only needs the role
# ARN as a variable.

resource "aws_ssm_parameter" "image_tag" {
  name        = local.image_tag_param
  description = "Image tag (commit SHA) the server runs. Written by the Deploy workflow."
  type        = "String"
  value       = "none"

  lifecycle {
    ignore_changes = [value]
  }
}

resource "aws_ssm_parameter" "deploy" {
  for_each = {
    "instance-id"      = aws_instance.server.id
    "image-repository" = aws_ecr_repository.server.repository_url
    "restart-document" = aws_ssm_document.restart.name
    "public-url"       = "https://${local.public_host}"
  }

  name  = "${local.deploy_path}/${each.key}"
  type  = "String"
  value = each.value
}

# Restarts the server so it pulls the image tag in SSM, then waits until
# /api/health answers. The Deploy workflow may run only this document.
resource "aws_ssm_document" "restart" {
  name            = "${var.name}-restart"
  document_type   = "Command"
  document_format = "YAML"

  content = yamlencode({
    schemaVersion = "2.2"
    description   = "Restart the ${var.name} server on the deployed image and wait for it to be healthy."
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "restart"
      inputs = {
        timeoutSeconds = "900"
        runCommand = [
          "set -euo pipefail",
          # When a unit fails to start, show why in the Deploy log.
          "if ! systemctl restart ${var.name}.service; then",
          "  systemctl --no-pager status ${var.name}-data.service ${var.name}.service docker.service >&2 || true",
          "  journalctl --unit ${var.name}-data.service --unit ${var.name}.service --boot --lines 80 --no-pager >&2",
          "  lsblk --output NAME,SERIAL,SIZE,FSTYPE,MOUNTPOINT >&2",
          "  exit 1",
          "fi",
          "for i in $(seq 1 120); do",
          "  if curl --silent --fail --max-time 5 http://127.0.0.1:${local.server_port}/api/health >/dev/null; then",
          "    echo healthy",
          # Push is optional. A failed diagnostic must never roll back a
          # healthy deployment. The quoted heredoc expands only in Docker.
          "    timeout -k 2s 5s docker exec -i ${var.name} sh -s <<'CHECK_PUSH' || echo apns=unknown",
          trimspace(file("${path.module}/../scripts/check-push.sh")),
          "CHECK_PUSH",
          "    exit 0",
          "  fi",
          "  sleep 5",
          "done",
          "echo 'the server did not become healthy within 10 minutes' >&2",
          "journalctl --unit ${var.name}.service --lines 50 --no-pager >&2",
          "exit 1",
        ]
      }
    }]
  })
}
