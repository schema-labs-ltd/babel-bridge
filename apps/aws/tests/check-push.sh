#!/bin/bash
# Exercise the same stdin script as SSM, with no inherited configuration.
set -euo pipefail

check() {
	local expected=$1 actual
	shift
	actual="$(env -i "$@" /bin/sh -s <scripts/check-push.sh 2>&1)"
	if [[ "$actual" != "apns=$expected" ]]; then
		echo "Expected only the fixed APNs status '$expected'." >&2
		exit 1
	fi
}

ids=(APNS_KEY_ID=fixture-key APNS_TEAM_ID=fixture-team)
key='APNS_PRIVATE_KEY_BASE64=placeholder=$HOME $(false)'
topic=APNS_BUNDLE_ID=com.vultuk.whatsapptranslator

check disabled
check incomplete "$key"
check incomplete "${ids[@]}" "$topic"
check incomplete "${ids[@]}" "$topic" "$key" APNS_TEAM_ID=
check other-topic "${ids[@]}" "$key" APNS_BUNDLE_ID=com.example.test
check configured "${ids[@]}" "$key" "$topic"
echo "APNs configuration checks passed."

# Stub the single read the Deploy workflow makes. A failed or ambiguous
# lookup must select the workflow's generic warning and emit no raw output.
aws() {
	[[ "$1 $2" == "ssm get-command-invocation" ]] || return 2
	echo "private stderr" >&2
	printf 'healthy\nprivate stdout\n%s\n' "$SSM_RESULT"
	return "$SSM_EXIT"
}
export -f aws

report() {
	local actual
	actual="$(SSM_RESULT="$1" SSM_EXIT="${3:-0}" bash scripts/report-push.sh id instance 2>&1 || echo unknown)"
	if [[ "$actual" != "$2" ]]; then
		echo 'Unexpected push deployment report.' >&2
		exit 1
	fi
}

report apns=configured 'iPhone push settings present for the iOS app.'
report apns=disabled '::warning::iPhone push disabled. Check the four APNS settings in Parameter Store.'
report apns=incomplete '::warning::iPhone push settings incomplete. Check the four APNS settings in Parameter Store.'
report apns=other-topic '::warning::The APNs topic differs from the iOS app bundle ID.'
report '' unknown
report 'apns=private' unknown
report $'apns=configured\napns=unknown' unknown
report apns=configured unknown 1
echo "APNs deployment reports passed."
