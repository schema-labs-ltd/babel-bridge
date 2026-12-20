# Read Xcode Cloud results on GitHub

The [Xcode Cloud status workflow](../../.github/workflows/xcode-cloud-status.yml)
follows the [internal TestFlight workflow](../../apps/ios/README.md) for
`com.vultuk.whatsapptranslator`. Xcode Cloud builds iOS and Mac. The reporting
job only reads App Store Connect and posts a GitHub commit status.

## One-time setup

1. In App Store Connect, create a **team** API key with the Developer role.
   Keep the downloaded private key in a secure location. An APNs key has a
   different purpose and does not grant App Store Connect access.
2. In the repository's **Settings → Environments**, create `release-read`
   and restrict deployments to the `main` branch. The job uses the environment
   without creating a deployment. Keep the secrets scoped to this environment.
3. Add the three environment secrets below. Never put private keys into the
   repository, workflow inputs, issue comments, screenshots or chat.

| Secret            | Value                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `ASC_KEY_ID`      | Key ID from App Store Connect                                                                        |
| `ASC_ISSUER_ID`   | Issuer ID for the team key                                                                           |
| `ASC_PRIVATE_KEY` | Full multiline contents of the downloaded App Store Connect `.p8`, including the BEGIN and END lines |

## Checking a build

A push to `main` that changes `apps/ios/` or `apps/web/public/sounds/`
starts the check. Every 15 minutes it revisits those pushes for three hours.
It uses the newest build of **Main – TestFlight (internal)** for the exact
source SHA on the main branch. Pull request builds are excluded.

Open the commit's **xcode-cloud / testflight** status. A successful result
names the Xcode Cloud build number. A failed, cancelled, errored or skipped
build links to the run. A pending build gets a final check after the window.
An unavailable result is reported as an error. A missing environment gives
a warning and leaves the status unset until setup is complete.

For a past merge, use **Actions → Xcode Cloud status → Run workflow** on
`main`. Supply the full 40-character SHA of a main push recorded by CI.
This reads the result once. If the build is still in progress, check again
after it finishes. No build is triggered or uploaded.
