# Check Apple push after a deploy

In the CloudWatch log group `/babel-bridge/production/server`, select the
`babel-bridge` stream. Start at the latest server restart and filter by
`"APNs"`. Use the same filter on the server log for a self-hosted instance.

1. Look for `APNs notifications enabled`. This means the local client loaded
   its signing configuration. If it says disabled, check the [four AWS
   settings](../aws/APNS.md) first.
2. After an eligible incoming message, look for
   `APNs live production accepted`. Apple accepted at least one normal
   alert for a release app. A `sandbox` acceptance covers development
   builds only. Neither confirms which device displayed a notification.
3. Confirm receipt on the intended device. Check notification permission,
   Focus, the chat's mute settings and the signed-in server. A test from
   the iPhone's Settings targets that installation. Neither a device test
   nor a broadcast test creates a live indicator.

The server records each outcome only once per environment per server run.
The indicators contain no device IDs, counts, message text or provider
response text. A previous failure and a later acceptance can both appear.
These records cannot tell you whether a particular message was delivered.
No live entry can simply mean there has been no eligible traffic.

| Indicator after `APNs live` | What to check |
| --- | --- |
| `no-registrations` | No devices were registered. Open the signed-in app and check permission. |
| `registration-error` | The server could not read or maintain registrations. Check database availability. |
| `production` or `sandbox` followed by `device-rejected` | Apple rejected a device token. Check registration on the correct build. |
| `topic-rejected` | Check the app's bundle ID and the key's topic permissions. |
| `authorization-failed` | Check signing key, key ID, team, scope and system time. |
| `transport-failed` | Check outbound connectivity and HTTP/2 over TLS to APNs. |
| `provider-rejected` | Apple returned another rejection. Check service availability and the payload. |
| `failed` | A send failed without a recognised cause. Check the release and configuration. |

All provider outcomes include the environment before the category. An
unrecognised environment appears as `unknown`. Keep keys, tokens and
message content out of diagnostics.
