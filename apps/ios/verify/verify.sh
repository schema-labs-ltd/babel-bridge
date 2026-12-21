#!/usr/bin/env bash
# ios:verify (issue #138, section 6): the Apple apps as they ship.
#
#   archive-ios   Release archive of WhatsAppTranslator, unsigned, with the
#                 embedded watch app, its complications and the three
#                 extensions (Notification Service, Send Activity, Intents)
#   archive-mac   Release archive of BabelBridgeMac, unsigned
#   archive-watch Release archive of the BabelBridgeWatch scheme, unsigned
#   ui-iphone     Notification Service and ConversationTranslationUITests on an iPhone 17
#   ui-ipad       ConversationTranslationUITests on an iPad
#   ui-watch      BabelBridgeWatchUITests on an Apple Watch
#
# A Release archive is what Xcode Cloud builds for TestFlight, so code that
# compiles only in Debug fails here on the pull request instead of after the
# merge. VERIFY_IOS_PART picks one part (apple.yml runs one per job); unset, it
# runs them all. Needs macOS with Xcode; DEVELOPER_DIR picks the Xcode.
set -euo pipefail

root=$(cd "$(dirname "$0")/../../.." && pwd)
project="${root}/apps/ios/WhatsAppTranslator.xcodeproj"
out="${VERIFY_IOS_OUTPUT:-${root}/output/verify/ios}"
derived="${VERIFY_IOS_DERIVED_DATA:-${root}/.deriveddata/verify}"
ios_runtime="${VERIFY_IOS_RUNTIME:-26.5}"
mkdir -p "$out"

# Unsigned, as apple.yml's build job: no team, no profiles, no entitlements.
unsigned=(
  CODE_SIGNING_ALLOWED=NO
  CODE_SIGNING_REQUIRED=NO
  "CODE_SIGN_IDENTITY="
  "DEVELOPMENT_TEAM="
  CODE_SIGN_STYLE=Manual
  "CODE_SIGN_ENTITLEMENTS="
  COMPILER_INDEX_STORE_ENABLE=NO
  ENABLE_PREVIEWS=NO
)

step() { printf '\n▶ %s\n' "$*"; }
fail() {
  printf '✗ %s\n' "$*" >&2
  exit 1
}

# Runs xcodebuild with its log in $out, and prints the errors on failure.
xcb() {
  local name=$1
  shift
  local log="${out}/${name}.log"
  local started=$SECONDS
  set +e
  xcodebuild "$@" >"$log" 2>&1
  local status=$?
  set -e
  if [ "$status" -ne 0 ]; then
    grep -E "error:|fatal error:|\*\* .* FAILED \*\*|Test Case .* failed|failed \(" "$log" | tail -n 80 >&2 || true
    tail -n 30 "$log" >&2
    fail "xcodebuild ${name} failed with status ${status} (log: ${log})"
  fi
  printf '✓ %s (%d s)\n' "$name" "$((SECONDS - started))"
}

# The simulator UDID of the first available device named $2 (or, with $3 set
# to "prefix", whose name starts with $2), on the runtime whose identifier
# contains $1 (such as iOS-26-5). Match the watchOS runtime exactly.
simulator() {
  xcrun simctl list devices available -j | python3 -c '
import json, sys
runtime, wanted, mode = sys.argv[1], sys.argv[2], sys.argv[3]
matches = (lambda name: name.startswith(wanted)) if mode == "prefix" else (lambda name: name == wanted)
devices = json.load(sys.stdin)["devices"]
for key in sorted(devices, reverse=True):
    if runtime not in key:
        continue
    if runtime.startswith("watchOS-") and key.rsplit(".", 1)[-1] != runtime:
        continue
    for device in devices[key]:
        if device["isAvailable"] and matches(device["name"]):
            print(device["udid"], device["name"], key.rsplit(".", 1)[-1], sep="\t")
            sys.exit(0)
sys.exit(1)
' "$1" "$2" "${3:-exact}"
}

# Boots simulator $1 and waits until it has finished booting. A test run that
# starts while a fresh simulator is still settling can stall it (system
# daemons restart and the app under test is killed).
boot() {
  xcrun simctl boot "$1" 2>/dev/null || true
  xcrun simctl bootstatus "$1" -b >/dev/null
}

# Checks that an archived app bundle exists and holds the given bundles.
expect_bundles() {
  local app=$1
  shift
  [ -d "$app" ] || fail "the archive has no ${app##*/}"
  for bundle in "$@"; do
    [ -d "${app}/${bundle}" ] || fail "${app##*/} does not embed ${bundle}"
    echo "  ${app##*/} embeds ${bundle}"
  done
}

# Executed counts include skipped tests. Require a real pass in the bundle
# xcodebuild just created, even if its log reports a positive test count.
expect_tests() {
  local name=$1
  xcrun xcresulttool get test-results summary --path "${out}/${name}.xcresult" --compact |
    python3 -c '
import json, sys
summary = json.load(sys.stdin)
passed = summary.get("passedTests", 0)
skipped = summary.get("skippedTests", 0)
print(f"  {passed} passed, {skipped} skipped")
if passed < 1 or summary.get("failedTests", 0):
    sys.exit("Expected passing tests and no failures")
' || fail "${name} did not return a passing test summary"
}

archive_ios() {
  step "Release archive of WhatsAppTranslator for iOS"
  local archive="${out}/WhatsAppTranslator.xcarchive"
  rm -rf "$archive"
  xcb archive-ios archive \
    -project "$project" -scheme WhatsAppTranslator -configuration Release \
    -destination "generic/platform=iOS" -archivePath "$archive" \
    -derivedDataPath "${derived}/archive-ios" "${unsigned[@]}"
  local app="${archive}/Products/Applications/WhatsAppTranslator.app"
  expect_bundles "$app" \
    PlugIns/NotificationService.appex \
    PlugIns/PhotoSendActivity.appex \
    PlugIns/WhatsAppTranslatorIntents.appex \
    Watch/BabelBridgeWatch.app
  expect_bundles "${app}/Watch/BabelBridgeWatch.app" \
    PlugIns/BabelBridgeWatchComplications.appex
}

# The companion normally belongs inside the iOS archive, which we also
# inspect. Install it into this separate archive for the scheme check only.
archive_watch() {
  step "Release archive of BabelBridgeWatch for watchOS"
  local archive="${out}/BabelBridgeWatch.xcarchive"
  rm -rf "$archive"
  xcb archive-watch archive \
    -project "$project" -scheme BabelBridgeWatch -configuration Release \
    -destination "generic/platform=watchOS" -archivePath "$archive" \
    -derivedDataPath "${derived}/archive-watch" "${unsigned[@]}" SKIP_INSTALL=NO
  expect_bundles "${archive}/Products/Applications/BabelBridgeWatch.app" \
    PlugIns/BabelBridgeWatchComplications.appex
}

archive_mac() {
  step "Release archive of BabelBridgeMac"
  local archive="${out}/BabelBridgeMac.xcarchive"
  rm -rf "$archive"
  xcb archive-mac archive \
    -project "$project" -scheme BabelBridgeMac -configuration Release \
    -destination "generic/platform=macOS" -archivePath "$archive" \
    -derivedDataPath "${derived}/archive-mac" "${unsigned[@]}" \
    ENABLE_HARDENED_RUNTIME=NO
  [ -d "${archive}/Products/Applications/Babel Bridge.app" ] ||
    fail "the archive has no Babel Bridge.app"
  echo "  Babel Bridge.app archived"
}

# simctl accepts a push even on runtimes that bypass the service extension.
# Run the extension's actual handler with the same fixture as a separate check.
notification() {
  local udid=$1
  local app="${derived}/ui-ios/Build/Products/Debug-iphonesimulator/WhatsAppTranslator.app"
  local fixture="${root}/apps/ios/Fixtures/communication-notification.apns"
  step "Check the Notification Service with the server's sample message"
  expect_bundles "$app" PlugIns/NotificationService.appex
  # Check the resolved metadata in the packaged extension, not just the
  # source files compiled into the test bundle.
  python3 - "$app/PlugIns/NotificationService.appex" <<'PY'
from pathlib import Path
import plistlib, sys

bundle = Path(sys.argv[1])
info = plistlib.loads((bundle / "Info.plist").read_bytes())
extension = info["NSExtension"]
if extension["NSExtensionPointIdentifier"] != "com.apple.usernotifications.service":
    sys.exit("Incorrect Notification Service extension point")
if extension["NSExtensionPrincipalClass"] != "NotificationService.NotificationService":
    sys.exit("Incorrect Notification Service principal class")
if not (bundle / info["CFBundleExecutable"]).is_file():
    sys.exit("Missing Notification Service executable")
PY
  rm -rf "${out}/notification.xcresult"
  xcb notification test-without-building \
    -project "$project" -scheme WhatsAppTranslator \
    -destination "id=${udid}" -derivedDataPath "${derived}/ui-ios" \
    -only-testing:WhatsAppTranslatorTests/WhatsAppTranslatorTests/testServerNotificationReachesServiceExtension \
    -resultBundlePath "${out}/notification.xcresult" "${unsigned[@]}"
  expect_tests notification
  xcrun simctl install "$udid" "$app"
  xcrun simctl push "$udid" "$fixture"
}

# ConversationTranslationUITests on one simulator: $1 is the device name, $2
# "prefix" to match the start of the name. A run takes about 15 minutes, so
# apple.yml runs the iPhone and the iPad in separate jobs.
ui_ios() {
  local runtime="iOS-${ios_runtime//./-}"
  local device
  device=$(simulator "$runtime" "$1" "${2:-exact}") || fail "no $1 simulator on iOS ${ios_runtime}"
  local udid=${device%%$'\t'*}
  local label
  label=$(printf '%s' "$device" | cut -f2 | tr -c 'A-Za-z0-9\n' '-')
  # bootstatus can finish while SpringBoard and the icon service are still
  # getting ready. Let them settle during the build, before the icon test
  # changes the Home Screen. Use the same simulator for install and XCTest.
  step "Boot the ${label} simulator before the UI build"
  boot "$udid"
  step "Build ConversationTranslationUITests for the simulator"
  xcb "ui-${label}-build" build-for-testing \
    -project "$project" -scheme WhatsAppTranslator -configuration Debug \
    -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "${derived}/ui-ios" "${unsigned[@]}"
  step "ConversationTranslationUITests on $(printf '%s' "$device" | cut -f2,3 | tr '\t' ' ')"
  # AppIconUITests uses SpringBoard immediately after launch. Wait for the
  # install before XCTest starts and target this device throughout the run.
  xcrun simctl install "$udid" "${derived}/ui-ios/Build/Products/Debug-iphonesimulator/WhatsAppTranslator.app"
  xcrun simctl get_app_container "$udid" com.vultuk.whatsapptranslator app >/dev/null
  rm -rf "${out}/ui-${label}.xcresult"
  # The iPad Pro simulator on the macOS runners drops some taps and presses:
  # a different, unrelated test fails on each run, and passes when run again,
  # while the iPhone runs the same tests cleanly. So a failed iPad test runs
  # once more, and report_retries names it. The iPhone run has no retry.
  local retry=()
  case "$1" in iPad*) retry=(-retry-tests-on-failure -test-iterations 2) ;; esac
  xcb "ui-${label}" test-without-building \
    -project "$project" -scheme WhatsAppTranslator \
    -destination "id=${udid}" -derivedDataPath "${derived}/ui-ios" \
    -only-testing:ConversationTranslationUITests -parallel-testing-enabled NO \
    ${retry[@]+"${retry[@]}"} \
    -resultBundlePath "${out}/ui-${label}.xcresult" "${unsigned[@]}"
  expect_tests "ui-${label}"
  report_retries "ui-${label}"
  # A simulator notification must never cover the controls a UI test taps.
  case "$1" in iPhone*) notification "$udid" ;; esac
}

# A test that passed only on its second try still passes the check, so name it
# in a warning and the job summary: a real flaky regression must not go unnoticed.
report_retries() {
  local retried
  retried=$(grep -oE "Test Case '[^']+' failed" "${out}/$1.log" | sort -u || true)
  [ -n "$retried" ] || return 0
  printf '%s\n' "$retried" | while IFS= read -r line; do
    printf '::warning title=%s test passed only on retry::%s\n' "$1" "$line"
  done
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    printf '### %s tests that passed only on retry\n\n%s\n' "$1" "$retried" >>"$GITHUB_STEP_SUMMARY"
  fi
}

# Crash reports show repeated dasd failures in the watchOS 26.5 simulator.
# Run only the Watch UI tests on 26.4. Keep the SDK and archives unchanged.
ui_watch() {
  local watch model="Apple Watch Series 11 (46mm)"
  watch=$(simulator "watchOS-26-4" "$model") || fail "no available $model simulator on watchOS 26.4"
  local udid=${watch%%$'\t'*}
  local app="${derived}/ui-watch/Build/Products/Debug-watchsimulator/BabelBridgeWatch.app"
  step "Boot the watch simulator before the UI build"
  boot "$udid"
  step "Build BabelBridgeWatchUITests for the simulator"
  xcb ui-watch-build build-for-testing \
    -project "$project" -scheme BabelBridgeWatch -configuration Debug \
    -destination "id=${udid}" -derivedDataPath "${derived}/ui-watch" "${unsigned[@]}"
  step "BabelBridgeWatchUITests on $(printf '%s' "$watch" | cut -f2,3 | tr '\t' ' ')"
  # The first launch on a new watch can race registration of the companion.
  # Install it on the very simulator the tests use before XCTest starts.
  xcrun simctl install "$udid" "$app"
  xcrun simctl get_app_container "$udid" com.vultuk.whatsapptranslator.watchkitapp app >/dev/null
  rm -rf "${out}/ui-watch.xcresult"
  xcb ui-watch test-without-building \
    -project "$project" -scheme BabelBridgeWatch -configuration Debug \
    -destination "id=${udid}" -derivedDataPath "${derived}/ui-watch" \
    -only-testing:BabelBridgeWatchUITests -parallel-testing-enabled NO \
    -retry-tests-on-failure -test-iterations 2 \
    -resultBundlePath "${out}/ui-watch.xcresult" "${unsigned[@]}"
  expect_tests ui-watch
  report_retries ui-watch
}

[ "$(uname -s)" = "Darwin" ] || fail "ios:verify needs macOS with Xcode"
# All of it: `| head` would end xcodebuild with SIGPIPE, which pipefail fails.
xcodebuild -version
started=$SECONDS
part="${VERIFY_IOS_PART:-all}"
case "$part" in
  archive-ios) archive_ios ;;
  archive-mac) archive_mac ;;
  archive-watch) archive_watch ;;
  ui-iphone) ui_ios "iPhone 17" ;;
  ui-ipad) ui_ios iPad prefix ;;
  ui-watch) ui_watch ;;
  all)
    archive_ios
    archive_mac
    archive_watch
    ui_ios "iPhone 17"
    ui_ios iPad prefix
    ui_watch
    ;;
  *) fail "unknown VERIFY_IOS_PART: ${part}" ;;
esac
printf '\nios:verify (%s) passed in %d s\n' "$part" "$((SECONDS - started))"
