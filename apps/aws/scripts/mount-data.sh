#!/bin/bash
# Mounts the data volume at $MOUNT_POINT, formatting it only when it has no
# filesystem yet (a brand-new volume). Installed on the instance by the boot
# script in apps/aws/terraform; settings come from /etc/<name>.env.
set -euo pipefail

# Nitro instances expose EBS volumes as NVMe devices whose serial is the
# volume id without its dash.
device="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${DATA_VOLUME_ID//-/}"

# Terraform attaches the volume after the instance starts, so wait for it.
for _ in $(seq 1 180); do
	[ -e "$device" ] && break
	sleep 5
done
if [ ! -e "$device" ]; then
	echo "data volume $DATA_VOLUME_ID is not attached" >&2
	exit 1
fi

if mountpoint --quiet "$MOUNT_POINT"; then
	exit 0
fi

if ! blkid "$device" >/dev/null 2>&1; then
	echo "formatting the new data volume $DATA_VOLUME_ID"
	mkfs.xfs -L "$NAME-data" "$device"
fi

mkdir -p "$MOUNT_POINT"
mount -o noatime "$device" "$MOUNT_POINT"
mkdir -p "$MOUNT_POINT/data"
