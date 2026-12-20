#!/bin/sh
# Passed on stdin to sh inside the healthy container by the restart document.
# Only these fixed labels may reach SSM and the public Deploy log. Do not
# print the environment, enable tracing, or pass settings to other processes.
set -eu
if [ -z "${APNS_KEY_ID-}${APNS_TEAM_ID-}${APNS_BUNDLE_ID-}${APNS_PRIVATE_KEY_BASE64-}" ]; then
	echo apns=disabled
elif [ -z "${APNS_KEY_ID-}" ] || [ -z "${APNS_TEAM_ID-}" ] ||
	[ -z "${APNS_BUNDLE_ID-}" ] || [ -z "${APNS_PRIVATE_KEY_BASE64-}" ]; then
	echo apns=incomplete
elif [ "$APNS_BUNDLE_ID" != com.vultuk.whatsapptranslator ]; then
	echo apns=other-topic
else
	echo apns=configured
fi
