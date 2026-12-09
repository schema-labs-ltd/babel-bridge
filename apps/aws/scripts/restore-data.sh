#!/bin/bash
# Replaces the server's /data on AWS with the contents of a .tar.gz archive,
# such as the latest Cloudflare R2 backup or a copy of another server's data
# directory. Runs from your own machine with AWS credentials for the account
# and the main stack's Terraform state (it reads the outputs).
#
#   apps/aws/scripts/restore-data.sh path/to/backup.tar.gz
#
# It uploads the archive to the transfer bucket, then, on the instance:
# stops the server, moves the current data aside to
# /srv/babel-bridge/previous-<time>/ (nothing is deleted), unpacks the archive
# into /srv/babel-bridge/data and starts the server again.
set -euo pipefail

archive="${1:?usage: restore-data.sh <archive.tar.gz>}"
[ -f "$archive" ] || {
	echo "no such file: $archive" >&2
	exit 1
}
gzip --test "$archive"

stack="$(cd "$(dirname "$0")/../terraform" && pwd)"
output() { terraform -chdir="$stack" output -raw "$1"; }
region="${AWS_REGION:-eu-west-2}"
bucket="$(output transfer_bucket)"
instance="$(output instance_id)"
key="restore/$(date -u +%Y-%m-%dT%H-%M-%SZ).tar.gz"

echo "Uploading $archive to s3://$bucket/$key"
aws s3 cp --region "$region" "$archive" "s3://$bucket/$key"

script=$(
	cat <<REMOTE
set -euo pipefail
systemctl stop babel-bridge.service
cd /srv/babel-bridge
if [ -d data ] && [ -n "\$(ls -A data)" ]; then
  previous="previous-\$(date -u +%Y-%m-%dT%H-%M-%SZ)"
  mv data "\$previous"
  echo "moved the old data to /srv/babel-bridge/\$previous"
fi
mkdir -p data
aws s3 cp --region $region "s3://$bucket/$key" /tmp/restore.tar.gz
tar -xzf /tmp/restore.tar.gz -C data
rm -f /tmp/restore.tar.gz
systemctl start babel-bridge.service
echo restored
REMOTE
)

echo "Restoring on $instance"
params="$(jq -n --arg script "$script" '{commands: [$script]}')"
command_id="$(aws ssm send-command --region "$region" \
	--instance-ids "$instance" \
	--document-name AWS-RunShellScript \
	--comment "babel-bridge restore-data.sh" \
	--parameters "$params" \
	--query Command.CommandId --output text)"

# Large archives take a while to download and unpack, so wait until the
# command has finished, however long that takes.
while :; do
	sleep 10
	status="$(aws ssm get-command-invocation --region "$region" \
		--command-id "$command_id" --instance-id "$instance" \
		--query Status --output text 2>/dev/null || echo Pending)"
	case "$status" in
	Pending | InProgress | Delayed) echo "  $status" ;;
	*) break ;;
	esac
done

aws ssm get-command-invocation --region "$region" \
	--command-id "$command_id" --instance-id "$instance" \
	--query '[StandardOutputContent, StandardErrorContent]' --output text
if [ "$status" != Success ]; then
	echo "The restore ended with status $status. The server may be stopped; check" >&2
	echo "it with: aws ssm start-session --target $instance" >&2
	exit 1
fi
echo "Restore complete."
