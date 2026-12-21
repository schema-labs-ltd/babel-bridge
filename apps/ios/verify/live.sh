#!/usr/bin/env bash
# Run only on disposable macOS runners. The UI uses the real Keychain, and
# the result bundle can contain screenshots, keystrokes and notifications.
set -euo pipefail
[[ "$OSTYPE" == darwin* && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]] || {
  echo "ios:verify-live needs a fresh GitHub-hosted Mac" >&2
  exit 1
}
umask 077
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
out="$root/output/verify/ios-live"
mkdir -p "$out"
private=$(mktemp -d "$RUNNER_TEMP/babel-live.XXXXXX")
trap 'rm -r "$private"' EXIT
# Only known phases and the runner's filtered output become evidence.
# Keep compiler and simulator diagnostics on this disposable runner.
: > "$out/journey.log"
exec 3>&1 >"$private/build.log" 2>&1
report() {
  echo "$1" | tee -a "$out/journey.log" >&3
}
trap 'report "Native verification failed at live.sh line $LINENO"' ERR
release="$root/target/release"
mkdir -p "$release"
report "Build the native Go bridge"
(cd apps/wa-bridge && go build -trimpath -o "$release/wa-bridge" .)
report "Build the release Rust server"
SKIP_GO_BUILD=1 cargo build --release --locked --quiet
report "Native build completed in $SECONDS s"

# Use the production target definitions. Generate the extra test targets
# outside the checkout because XcodeGen also writes the Info.plist files.
report "Generate the private Xcode project"
git archive HEAD apps/ios apps/web/public/sounds | tar -x -C "$private"
ios="$private/apps/ios"
(cd "$ios" && "$XCODEGEN_BIN" generate --spec live-project.yml)
case "$LIVE_PLATFORM" in
  iphone)
    scheme=VerifyLivePhone
    # The setup screen writes credentials to Keychain before it opens Chats.
    # Give the simulator app its own ad hoc identity, without shared groups.
    signing=(CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-)
    # Startup calls INPreferences.requestSiriAuthorization. Keep just its
    # entitlement in this private XcodeGen copy, with no shared Keychain.
    python3 - "$ios" <<'PYTHON'
import plistlib, sys
from pathlib import Path
root = Path(sys.argv[1])
app = root / "WhatsAppTranslator"
info = plistlib.loads((app / "Info.plist").read_bytes())
usage = info.get("NSSiriUsageDescription")
if not isinstance(usage, str) or not usage.strip() or info.get("KeychainAccessGroup") != "":
    sys.exit("Invalid simulator settings")
for target, entitlements in [
    ("WhatsAppTranslator", {"com.apple.developer.siri": True}),
    ("WhatsAppTranslatorIntents", {}),
]:
    path = root / target / (target + ".entitlements")
    if not path.is_file():
        sys.exit("Missing simulator entitlements")
    path.write_bytes(plistlib.dumps(entitlements))
PYTHON
    report "Start the iPhone simulator"
    udid=$(xcrun simctl list devices available --json | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"].get("com.apple.CoreSimulator.SimRuntime.iOS-26-5", [])
phones = [d for d in devices if d["name"].startswith("iPhone ")]
if not phones:
    sys.exit("No available iPhone simulator on the pinned iOS 26.5 runtime")
print(next((d for d in phones if d["name"] == "iPhone 17"), phones[0])["udid"])
')
    destination="id=$udid"
    xcrun simctl bootstatus "$udid" -b >/dev/null
    ;;
  mac)
    scheme=VerifyLiveMac
    signing=(CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= CODE_SIGN_ENTITLEMENTS=)
    destination="platform=macOS,arch=arm64"
    ;;
  *) report "Expected LIVE_PLATFORM=iphone or mac"; exit 1 ;;
esac
args=(
  -project "$ios/LiveVerification.xcodeproj" -scheme "$scheme"
  -destination "$destination" -configuration Debug
  -derivedDataPath "$private/build"
  "${signing[@]}" CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=
  ENABLE_HARDENED_RUNTIME=NO COMPILER_INDEX_STORE_ENABLE=NO ENABLE_PREVIEWS=NO
)
report "Build $scheme"
if ! xcodebuild build-for-testing "${args[@]}" >"$private/compile.log" 2>&1; then
  # Only print the failing line numbers. Swift diagnostics can include
  # snippets of source code with test data.
  while read -r file line; do
    report "Compile error at $file.swift line $line"
  done < <(sed -En 's/^.*(LiveBridgeUITests|LivePhoneNavigation)\.swift:([0-9]{1,4}):[0-9]+: (fatal )?error:.*$/\1 \2/p' "$private/compile.log" | sort -u -k1,1 -k2,2n)
  report "Build failed for $scheme"
  exit 1
fi
report "Starting $scheme with the local server at $SECONDS s"
if [[ "$LIVE_PLATFORM" == iphone ]]; then touch "$private/test-start"; fi
if ! node apps/ios/verify/live-runner.mjs "$release" "$private" "${args[@]}" |
  tee -a "$out/journey.log" >&3; then
  if [[ "$LIVE_PLATFORM" == iphone ]]; then
    if grep -qx "UI: app-exited" "$out/journey.log"; then
      # Inspect only a fresh report for our app on this simulator. Report
      # a clue from the crash itself, never names, paths or the raw report.
      clue=$(python3 - "$udid" "$private/test-start" <<'PYTHON'
import json, sys, time
from pathlib import Path
device = f"/Devices/{sys.argv[1]}/"
start = Path(sys.argv[2]).stat().st_mtime
reports = Path.home() / "Library/Logs/DiagnosticReports"
for path in reports.glob("WhatsAppTranslator-*.ips"):
    try:
        if not start <= path.stat().st_mtime <= time.time():
            continue
        with path.open() as report:
            report.readline()  # IPS metadata header
            crash = json.load(report)
        if (crash.get("procName") != "WhatsAppTranslator"
                or crash.get("bundleInfo", {}).get("CFBundleIdentifier") != "com.vultuk.whatsapptranslator"
                or device not in crash.get("procPath", "")):
            continue
        evidence = [crash.get(k) for k in ("termination", "exception", "asi", "lastExceptionBacktrace")]
        evidence.extend(t.get("frames") for t in crash.get("threads", []) if t.get("triggered"))
        text = json.dumps(evidence).lower()
        if any(term in text for term in ("requestsiriauthorization", "nssiriusagedescription", "com.apple.developer.siri")):
            print("siri")
        elif "entitlement" in text:
            print("entitlement")
        elif "assertion" in text:
            print("assertion")
        elif crash.get("termination"):
            print("termination")
        break
    except (OSError, ValueError, TypeError, AttributeError):
        continue
PYTHON
      ) || clue=""
      report "App exit evidence: ${clue:-unknown}"
    fi
    # The alert message can contain request details. Extract only a known
    # AppLog.kind from this app's connection failure, never the description.
    kind=$(xcrun simctl spawn "$udid" log show --last 12m --style ndjson \
      --predicate 'subsystem == "com.vultuk.whatsapptranslator" AND category == "ui" AND eventMessage BEGINSWITH "Couldn’t connect: "' |
      python3 -c '
import json, re, sys
for line in sys.stdin:
    try:
        item = json.loads(line)
    except ValueError:
        continue
    if not isinstance(item, dict) or item.get("subsystem") != "com.vultuk.whatsapptranslator" or item.get("category") != "ui":
        continue
    text = item.get("eventMessage", "")
    if not isinstance(text, str) or not text.startswith("Couldn’t connect: "):
        continue
    kind = text.removeprefix("Couldn’t connect: ").partition(" ")[0]
    if re.fullmatch(r"(WhatsAppTranslator\.)?CredentialStore\.KeychainError\(-?[0-9]+\)", kind):
        print("KeychainError")
    elif re.fullmatch(r"URLError\(-?[0-9]+\)", kind):
        print("URLError")
    elif kind in ("APIError.unauthorized", "APIError.server", "APIError.decoding"):
        print(kind)
' | tail -1) || kind=""
    if [[ -n "$kind" ]]; then report "Connection error: $kind"; fi
  fi
  exit 1
fi
report "Completed $scheme in $SECONDS s"
