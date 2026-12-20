#!/bin/bash
# Run after a successful restart. Only publish a fixed message, never SSM
# output (which can also include unrelated lines from the host).
set -euo pipefail

if ! output="$(AWS_MAX_ATTEMPTS=2 aws ssm get-command-invocation --command-id "$1" \
	--instance-id "$2" --query StandardOutputContent --output text \
	--cli-connect-timeout 3 --cli-read-timeout 5 2>/dev/null)"; then
	exit 1
fi
case "$(grep '^apns=' <<<"$output" || true)" in
	apns=configured) echo "iPhone push settings present for the iOS app." ;;
	apns=disabled) echo "::warning::iPhone push disabled. Check the four APNS settings in Parameter Store." ;;
	apns=incomplete) echo "::warning::iPhone push settings incomplete. Check the four APNS settings in Parameter Store." ;;
	apns=other-topic) echo "::warning::The APNs topic differs from the iOS app bundle ID." ;;
	*) exit 1 ;;
esac
