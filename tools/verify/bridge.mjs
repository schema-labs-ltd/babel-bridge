// wa-bridge:verify — the Go bridge as shipped, from issue #138, section 3.
//
// Builds the bridge exactly as the Dockerfile's go-builder stage does
// (golang:1.27-bookworm, CGO_ENABLED=1, -ldflags="-s -w"), then runs that
// binary in fake mode and speaks the JSON line protocol the Rust server uses:
// every command in fixtures/bridge/commands goes in on stdin, and every event
// that comes out on stdout must parse and match the shape of the
// fixtures/bridge/events files of its type. Real WhatsApp is out of scope;
// session_upgrade_test.go guards whatsmeow session upgrades.
//
// Environment (all optional):
//   VERIFY_BRIDGE_IMAGE  an image that already holds the binary
//   VERIFY_BRIDGE_PATH   the binary's path in that image (default /build/wa-bridge)
//   VERIFY_EVIDENCE_DIR  where the step log and event type summaries go
//                        (default: output/verify/wa-bridge)
//   VERIFY_DOCKER_BUILD_FLAGS extra `docker build` flags for this machine

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { step, until } from "./lib/client.mjs";
import {
  eventProblems,
  eventSummary,
  hasProgress,
  hasReceipts,
} from "./lib/bridge-events.mjs";
import { docker } from "./lib/docker.mjs";
import { readFixture } from "./lib/shape.mjs";

const ROOT = new URL("../../", import.meta.url);
const evidence = process.env.VERIFY_EVIDENCE_DIR ?? "output/verify/wa-bridge";
const stepLog = join(evidence, "steps.log");
const log = (line) => {
  console.log(line);
  appendFileSync(stepLog, `${line}\n`);
};

const readFixtures = (dir) => {
  const path = new URL(`fixtures/bridge/${dir}/`, ROOT);
  return readdirSync(path)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => readFixture(new URL(name, path)));
};

// Runs the bridge and returns a handle that sends commands and collects events.
function startBridge(image, path, env) {
  const name = `verify-bridge-${randomBytes(8).toString("hex")}`;
  const args = [
    "run",
    "--rm",
    "--name",
    name,
    "--network",
    "none",
    "--interactive",
  ];
  for (const key of Object.keys(env)) args.push("--env", key);
  // The server passes a data directory; fake mode never writes to it.
  args.push("--entrypoint", path, image, "--data-dir", "/tmp/wa-bridge-data");
  const child = spawn("docker", args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const bridge = { name, child, events: [], exit: null };
  let buffer = "";
  function parseLine(line) {
    if (!line.trim()) return;
    try {
      bridge.events.push(JSON.parse(line));
    } catch {
      bridge.events.push({ type: "unparsable" });
    }
  }
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      parseLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  });
  child.on("error", () => {
    bridge.exit = "spawn failed";
  });
  bridge.exited = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      parseLine(buffer);
      bridge.exit = code ?? signal ?? "unexpected exit";
      resolve(bridge.exit);
    });
  });
  child.stdin.on("error", (error) => {
    bridge.stdinError = error;
  });
  bridge.send = (command) => {
    if (bridge.stdinError || bridge.exit !== null) {
      throw new Error(`the bridge is not running (exit ${bridge.exit})`);
    }
    child.stdin.write(`${JSON.stringify(command)}\n`);
  };
  bridge.of = (type) => bridge.events.filter((event) => event?.type === type);
  return bridge;
}

async function buildBridgeImage(tag) {
  const flags = (process.env.VERIFY_DOCKER_BUILD_FLAGS ?? "")
    .split(/\s+/)
    .filter(Boolean);
  await docker([
    "build",
    "--target",
    "go-builder",
    "--tag",
    tag,
    ...flags,
    ".",
  ]);
}

async function finish(name, bridge, fixtures) {
  if (bridge.exit === null) {
    bridge.child.stdin.end();
    bridge.child.kill();
    await docker(["rm", "--force", bridge.name], { quiet: true }).catch(
      () => {},
    );
  }
  const summaries = bridge.events.map((event) =>
    JSON.stringify(eventSummary(event, fixtures)),
  );
  writeFileSync(join(evidence, `${name}.jsonl`), summaries.join("\n") + "\n");
}

async function checkExit(bridge) {
  let timer;
  try {
    const code = await Promise.race([
      bridge.exited,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 10_000);
      }),
    ]);
    if (code !== 0) throw new Error(`bridge exited with ${code}`);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const eventFixtures = readFixtures("events");
  const commands = readFixtures("commands");
  const disconnects = commands.filter((cmd) => cmd.type === "disconnect");
  const logouts = commands.filter((cmd) => cmd.type === "logout");
  if (!disconnects.length || !logouts.length)
    throw new Error("missing disconnect or logout fixture");
  let image = process.env.VERIFY_BRIDGE_IMAGE;
  const path = process.env.VERIFY_BRIDGE_PATH || "/build/wa-bridge";
  const created = [];
  if (!image) {
    image = `wa-bridge:verify-${randomBytes(3).toString("hex")}`;
    created.push(image);
    await step("build the bridge as the go-builder stage does", log, () =>
      buildBridgeImage(image),
    );
  }
  try {
    await commandsJourney(image, path, eventFixtures, commands, disconnects[0]);
    await qrJourney(image, path, eventFixtures);
    // Each terminal command needs its own running process.
    for (const [index, cmd] of [
      ...disconnects.slice(1),
      ...logouts,
    ].entries()) {
      await terminalJourney(image, path, eventFixtures, cmd, index);
    }
  } finally {
    for (const tag of created) {
      await docker(["image", "rm", "--force", tag], { quiet: true }).catch(
        () => {},
      );
    }
  }
}

function checkEvents(bridge, fixtures) {
  const problems = [];
  bridge.events.forEach((event, index) => {
    if (event?.type === "unparsable") {
      problems.push(`line ${index + 1} is not JSON`);
      return;
    }
    for (const problem of eventProblems(fixtures, event)) {
      problems.push(`line ${index + 1}: ${problem}`);
    }
  });
  const warnings = bridge
    .of("log")
    .filter(
      (e) =>
        e.level === "error" ||
        (e.level === "warn" &&
          e.message !== "Fake bridge ignored command: set_presence"),
    );
  if (bridge.of("error").length || warnings.length)
    problems.push("unexpected bridge error or warning");
  if (problems.length > 0) {
    throw new Error([...new Set(problems)].slice(0, 20).join("; "));
  }
}

const ENDING = new Set(["disconnect", "logout"]);

async function commandsJourney(image, path, fixtures, commands, disconnect) {
  const bridge = startBridge(image, path, { WA_FAKE_BRIDGE: "true" });
  try {
    await step("the fake bridge connects and syncs history", log, () =>
      until("connected and history", 60_000, () => {
        const connected = bridge.of("connected").length > 0;
        const states = bridge.of("connection_state").map((e) => e.state);
        const history = bridge.of("message").filter((e) => e.is_history);
        return connected && states.includes("connected") && history.length > 0;
      }),
    );
    const sends = [];
    // set_presence has no fake-mode answer; the bridge logs that it ignored it.
    await step(
      "every fixture command is written to the bridge",
      log,
      async () => {
        for (const json of commands) {
          if (ENDING.has(json.type)) continue;
          bridge.send(json);
          if (json.type.startsWith("send")) sends.push(json);
        }
      },
    );
    await step("each send reports a result", log, () =>
      until("send results", 10_000, () =>
        sends.every((command) =>
          bridge
            .of("send_result")
            .some((e) => e.request_id === command.request_id && e.success),
        ),
      ),
    );
    await step("the album send reports progress", log, () =>
      until("send progress", 5_000, () => hasProgress(sends, bridge.events)),
    );
    await step("mark_read and get_profile_picture are answered", log, () =>
      until("answers", 5_000, () => {
        const reads = commands.filter((c) => c.type === "mark_read");
        const pictures = commands.filter(
          (c) => c.type === "get_profile_picture",
        );
        return (
          reads.length &&
          pictures.length &&
          reads.every((json) =>
            bridge
              .of("read_receipt_result")
              .some(
                (e) => e.message_id === json.message_id && e.success === true,
              ),
          ) &&
          pictures.every((json) =>
            bridge
              .of("profile_picture")
              .some(
                (e) =>
                  e.request_id === json.request_id &&
                  e.jid === json.to &&
                  !e.error,
              ),
          )
        );
      }),
    );
    await step("sent messages are delivered, then read", log, () =>
      until("receipts", 10_000, () => hasReceipts(sends, bridge.events)),
    );
    await step(
      "the disconnect command stops the bridge with exit 0",
      log,
      async () => {
        bridge.send(disconnect);
        await checkExit(bridge);
      },
    );
    await step("every event matches fixtures/bridge/events", log, () =>
      checkEvents(bridge, fixtures),
    );
    const types = [...new Set(bridge.events.map((e) => e.type))].sort();
    log(`  event types: ${types.join(", ")}`);
  } finally {
    await finish("commands", bridge, fixtures);
  }
}

async function qrJourney(image, path, fixtures) {
  const bridge = startBridge(image, path, { WA_FAKE_BRIDGE: "qr" });
  try {
    await step("WA_FAKE_BRIDGE=qr shows a code, then connects", log, () =>
      until("qr then connected", 60_000, () => {
        const qr = bridge.events.findIndex(
          (e) => e?.type === "qr" && e.data?.length > 0,
        );
        const connected = bridge.events.findIndex(
          (e) => e?.type === "connected",
        );
        return connected >= 0 && { qr, connected };
      }).then(({ qr, connected }) => {
        if (qr < 0 || qr > connected) {
          throw new Error("connected before showing a QR code");
        }
      }),
    );
    await step("closing stdin stops the bridge with exit 0", log, async () => {
      bridge.child.stdin.end();
      await checkExit(bridge);
    });
    await step("QR mode events match fixtures/bridge/events", log, () =>
      checkEvents(bridge, fixtures),
    );
  } finally {
    await finish("qr", bridge, fixtures);
  }
}

async function terminalJourney(image, path, fixtures, cmd, index) {
  const bridge = startBridge(image, path, { WA_FAKE_BRIDGE: "true" });
  try {
    await step("the fake bridge connects again", log, () =>
      until("connected", 60_000, () => bridge.of("connected").length > 0),
    );
    await step(`${cmd.type} exits 0`, log, async () => {
      bridge.send(cmd);
      await checkExit(bridge);
      if (cmd.type === "logout" && bridge.of("logged_out").length === 0)
        throw new Error("no logged_out");
    });
    await step(`${cmd.type} events match fixtures/bridge/events`, log, () =>
      checkEvents(bridge, fixtures),
    );
  } finally {
    await finish(`${cmd.type}-${index}`, bridge, fixtures);
  }
}

mkdirSync(evidence, { recursive: true });
writeFileSync(stepLog, "");
const startedAt = Date.now();
try {
  await main();
  log(
    `wa-bridge:verify passed in ${Math.round((Date.now() - startedAt) / 1000)} s`,
  );
} catch (error) {
  log(
    `wa-bridge:verify FAILED at "${error.step ?? "setup"}": ${error.message}`,
  );
  process.exitCode = 1;
}
