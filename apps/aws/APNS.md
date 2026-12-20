# Set up iPhone push on AWS

Use this for the existing production stack after Terraform creates the four
SecureStrings. A data restore moves conversations and registrations. Apple
signing credentials must be configured separately.

1. On your computer, keep the original APNs signing key outside the checkout.
   Use the Apple Push Notifications service key for the app's developer team.
   An App Store Connect API key can have the same file format but cannot send
   notifications. Keep the key out of chat, GitHub and shell history.
2. Use a current checkout of `main` and an AWS session for the Deploy account.
   The command uses the standard AWS SDK credential chain, including
   `AWS_PROFILE`. It needs `ssm:GetParameters` with decryption on the four
   `/babel-bridge/production/env/APNS_*` settings in `eu-west-2` and
   `ssm:PutParameter` to fill them. It does not use the GitHub deploy role.
3. With [uv](https://docs.astral.sh/uv/) installed, check the settings from
   the repository root. Paste the path to the local file at the hidden prompt.
   The script reads the ID from `AuthKey_<ID>.p8`, or asks if it was renamed.

   ```sh
   uv run apps/aws/scripts/setup_apns.py
   ```

4. If the check finds placeholders, wait for any deployment to finish and
   avoid simultaneous edits. Fill the missing settings with the same file.

   ```sh
   uv run apps/aws/scripts/setup_apns.py --apply
   ```

   The script sends the single-line base64 key directly to Parameter Store.
   It checks the final values and refuses to replace conflicting credentials.
   Parameter Store has no transaction across the four writes. If a write
   fails, the script tries to restore the placeholders it changed. If it
   cannot confirm recovery, check all four before restarting. A partial
   configuration can prevent startup. To disable push, set all four to
   `unset` in the AWS console.

5. Run **Deploy** on `main` to reload the settings. Check the restart step
   for the iOS app topic. Signing permission and actual delivery require an
   eligible new message. Check the phone's notification permission and
   CloudWatch for APNs errors. The broadcast test endpoint alerts every
   registered device.

For another deployment or key rotation, use the [manual settings](../../README.md#deploy-on-aws).
