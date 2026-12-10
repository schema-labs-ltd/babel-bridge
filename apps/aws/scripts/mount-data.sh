#!/bin/bash
# Mounts the data volume at $MOUNT_POINT, formatting it only when it has no
# filesystem yet (a brand-new volume). Installed on the instance by the boot
# script in apps/aws/terraform; settings come from /etc/<name>.env.
set -euo pipefail

# Nitro instances expose EBS volumes as NVMe devices whose serial is the
# volume id without its dash. udev links it by id; lsblk finds it by serial
# if the link is missing.
serial="${DATA_VOLUME_ID//-/}"
find_device() {
	local link="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_$serial" name
	if [ -e "$link" ]; then
		readlink -f "$link"
		return
	fi
	name="$(lsblk --nodeps --noheadings --output NAME,SERIAL | awk -v s="$serial" '$2 == s { print $1; exit }')"
	if [ -n "$name" ]; then echo "/dev/$name"; fi
}

# Terraform attaches the volume after the instance starts, so wait for it.
device=""
for _ in $(seq 1 180); do
	device="$(find_device)"
	[ -n "$device" ] && break
	sleep 5
done
if [ -z "$device" ]; then
	echo "data volume $DATA_VOLUME_ID is not attached" >&2
	exit 1
fi

if mountpoint --quiet "$MOUNT_POINT"; then
	exit 0
fi

if ! blkid "$device" >/dev/null 2>&1; then
	echo "formatting the new data volume $DATA_VOLUME_ID"
	# XFS labels are at most 12 characters.
	mkfs.xfs -L "${NAME:0:12}" "$device"
fi

mkdir -p "$MOUNT_POINT"
mount -o noatime "$device" "$MOUNT_POINT"
mkdir -p "$MOUNT_POINT/data"
