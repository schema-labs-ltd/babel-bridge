#!/bin/bash
# Runs the server container in the foreground for systemd. Installed on the
# instance by the boot script in apps/aws/terraform; settings come from
# /etc/<name>.env.
#
# The image tag comes from SSM (the Deploy workflow writes it), and the
# server's settings from the SecureString parameters under $ENV_PATH. Only
# the names in $ENV_ALLOWLIST reach the container.
set -euo pipefail

tag="$(aws ssm get-parameter --region "$REGION" --name "$IMAGE_TAG_PARAM" \
	--query Parameter.Value --output text)"
if [ -z "$tag" ] || [ "$tag" = "none" ]; then
	echo "no image deployed yet; waiting for the Deploy workflow" >&2
	sleep 60
	exit 1
fi

registry="${IMAGE_REPOSITORY%%/*}"
aws ecr get-login-password --region "$REGION" |
	docker login --username AWS --password-stdin "$registry" >/dev/null
docker pull --quiet "$IMAGE_REPOSITORY:$tag"

# Keep the running image and the two newest others (for a quick rollback);
# remove older ones so deploys never fill the root volume.
docker images "$IMAGE_REPOSITORY" --format '{{.Tag}}' |
	{ grep -vxF "$tag" || true; } | tail -n +3 |
	while read -r old; do
		docker rmi "$IMAGE_REPOSITORY:$old" >/dev/null || true
	done
docker image prune --force >/dev/null || true

# The env file lives in /run (memory only) and only root can read it.
env_file="/run/$NAME/server.env"
install -d -m 0700 "/run/$NAME"
umask 077
aws ssm get-parameters-by-path --region "$REGION" --path "$ENV_PATH" \
	--with-decryption --output json |
	jq -r --arg allow "$ENV_ALLOWLIST" '
		($allow | split(" ")) as $names
		| .Parameters[]
		| {name: (.Name | split("/") | last), value: .Value}
		| select(.name as $n | $names | index($n))
		| select(.value != "unset")
		| select(.value | test("\n") | not)
		| "\(.name)=\(.value)"' >"$env_file"

# --init reaps the bridge and ffmpeg child processes and forwards SIGTERM.
exec docker run --rm --init --name "$NAME" \
	--publish "$SERVER_PORT:$SERVER_PORT" \
	--volume "$MOUNT_POINT/data:/data" \
	--env-file "$env_file" \
	--env WA_WEB=true \
	--env WA_HOST=0.0.0.0 \
	--env "WA_PORT=$SERVER_PORT" \
	--env WA_DATA_DIR=/data \
	--env "WA_GIT_COMMIT=$tag" \
	--log-driver awslogs \
	--log-opt "awslogs-region=$REGION" \
	--log-opt "awslogs-group=$LOG_GROUP" \
	--log-opt "awslogs-stream=$NAME" \
	"$IMAGE_REPOSITORY:$tag"
