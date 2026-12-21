import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withLiveServer } from "./live-server.mjs";

const [release, directory, ...args] = process.argv.slice(2);
const bundle = join(directory, "live.xcresult");
const log = join(directory, "test.log");

// XCTest echoes typed text and can include whole accessibility trees and
// screenshots in a failure. Only export known phase names, line numbers and
// counts. Neither the raw result bundle nor the console log leaves the runner.
function reportPhases() {
  const raw = readFileSync(log, "utf8");
  const phases = new Set([
    "setup",
    "address-mismatch",
    "authentication",
    "permission-declined",
    "connection-alert",
    "app-exited",
    "app-inactive",
    "system-alert",
    "app-alert",
    "setup-still-open",
    "connecting",
    "chats-blocked",
    "chats-missing",
    "navigation",
    "toolbar-blocked",
    "chats",
    "feed-empty",
    "feed-loaded",
    "feed-covered",
    "feed-earlier",
    "feed-later",
    "feed-incomplete",
    "heading-unavailable",
    "heading-tap",
    "detail-missing",
    "conversation",
    "contacts",
    "source",
    "first-send",
    "receipt",
    "translation",
    "keyboard-clear",
    "toggle-off",
    "toggle-on",
    "menu-request",
    "menu-open",
    "menu-action",
    "menu-missing",
    "reply-missing",
    "action-missing",
    "translation-missing",
    "translated",
    "restart",
    "recovery",
    "online",
    "complete",
  ]);
  let translated = false;
  for (const match of raw.matchAll(
    /BABEL-LIVE ([a-z-]+)(?=\s|$)|(LiveBridgeUITests|LivePhoneNavigation)\.swift:(\d{1,4}):(?:\d+:)? error:/g,
  )) {
    if (match[1] && !phases.has(match[1])) continue;
    if (match[1] === "translated") translated = true;
    console.log(
      match[1]
        ? "UI: " + match[1]
        : "UI failure at " + match[2] + ".swift line " + match[3],
    );
  }
  return translated;
}

async function suite(settings) {
  const file = openSync(log, "wx", 0o600);
  let code, translated;
  try {
    const test = spawn(
      "xcodebuild",
      [
        "test-without-building",
        ...args,
        "-parallel-testing-enabled",
        "NO",
        "-resultBundlePath",
        bundle,
      ],
      {
        env: { ...process.env, ...settings },
        stdio: ["ignore", file, file],
        // A cold simulator can spend four minutes in setup and prompts
        // alone. Leave room for the chat, restart and second send.
        timeout: process.env.LIVE_PLATFORM === "iphone" ? 1_080_000 : 600_000,
      },
    );
    [code] = await once(test, "close");
  } finally {
    closeSync(file);
    translated = reportPhases();
  }
  if (code !== 0) throw new Error("native UI test failed");
  // Refreshing an enabled chat can translate automatically. Require the
  // marker from the manual menu action as well as the stored translation.
  if (!translated) throw new Error("missing manual translation confirmation");
  const result = JSON.parse(
    execFileSync(
      "xcrun",
      [
        "xcresulttool",
        "get",
        "test-results",
        "summary",
        "--path",
        bundle,
        "--compact",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  if (
    result.passedTests !== 1 ||
    result.failedTests !== 0 ||
    result.skippedTests !== 0 ||
    (result.totalTestCount !== undefined && result.totalTestCount !== 1)
  ) {
    throw new Error("expected exactly one passing UI test");
  }
  console.log("XCTest: 1 passed, 0 failed, 0 skipped");
}

try {
  await withLiveServer(release, suite, console.log);
} catch (error) {
  // Underlying HTTP errors may include contact paths. Don't log them.
  const known = [
    "native UI test failed",
    "missing manual translation confirmation",
    "expected exactly one passing UI test",
    "UI test did not restart the server",
    "native server did not stop cleanly",
    "native server exited at startup",
    "/api/status does not match the API fixture",
    "expected a running, password-protected server",
    "expected a saved translation before checking receipts",
  ];
  console.log(
    known.includes(error.message)
      ? error.message
      : "Native journey failed. See the last verified step above.",
  );
  process.exitCode = 1;
}
