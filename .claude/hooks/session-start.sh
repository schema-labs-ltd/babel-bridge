#!/bin/bash
# Prepares a Claude Code cloud session so `make check` runs without first-use
# downloads: ffmpeg for the Rust tests, Nx and the npm workspaces, Playwright's
# Chromium, Terraform, crates, and the Go toolchain and modules that apps/wa-bridge/go.mod
# pins. Local sessions are left alone.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}"

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "Installing ffmpeg for the Rust tests"
  if [ "$(id -u)" = 0 ]; then sudo_cmd=""; else sudo_cmd="sudo -n"; fi
  $sudo_cmd apt-get update -qq && $sudo_cmd apt-get install -y -qq ffmpeg >/dev/null \
    || echo "warning: could not install ffmpeg; cargo test will fail until it is installed" >&2
fi

TERRAFORM_VERSION=1.17.3
if ! terraform version 2>/dev/null | grep -q "v$TERRAFORM_VERSION"; then
  echo "Installing Terraform $TERRAFORM_VERSION for apps/aws"
  if [ "$(id -u)" = 0 ]; then sudo_cmd=""; else sudo_cmd="sudo -n"; fi
  tmp="$(mktemp -d)"
  base="https://releases.hashicorp.com/terraform/$TERRAFORM_VERSION"
  zip="terraform_${TERRAFORM_VERSION}_linux_amd64.zip"
  if curl -fsSL -o "$tmp/$zip" "$base/$zip" \
    && curl -fsSL -o "$tmp/SHA256SUMS" "$base/terraform_${TERRAFORM_VERSION}_SHA256SUMS" \
    && (cd "$tmp" && sha256sum --check --ignore-missing --quiet SHA256SUMS) \
    && unzip -q -o "$tmp/$zip" -d "$tmp" \
    && $sudo_cmd install -m 0755 "$tmp/terraform" /usr/local/bin/terraform; then
    :
  else
    echo "warning: could not install Terraform; the aws checks will fail until it is installed" >&2
  fi
  rm -rf "$tmp"
fi

echo "Installing Nx and the npm workspaces"
make --no-print-directory web-deps
make --no-print-directory extension-browser \
  || echo "warning: Playwright Chromium is missing; make extension-test will try again" >&2

echo "Fetching Rust crates"
cargo fetch --locked --quiet

echo "Fetching the Go toolchain and modules"
(cd apps/wa-bridge && go mod download)

echo "Session ready. Run 'make check' before pushing, or 'make check-fast' while iterating."
