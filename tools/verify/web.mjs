// web:verify — the web app in real browsers, from issue #138, section 4.
//
// Starts the production image as server:verify does (sign-in on, a volume on
// /data, WA_FAKE_BRIDGE and WA_FAKE_AI), then runs the Playwright journeys in
// apps/web/verify on each browser profile: Chromium desktop, Chromium on a
// Pixel and WebKit on an iPhone. Each profile gets a fresh container on a
// fixed port, because the journeys restart it, sign out and change settings.
// Storybook is built first through the target's dependsOn.
//
// Environment (all optional):
//   VERIFY_IMAGE        use this image instead of building the working tree
//   VERIFY_WEB_PROFILES comma-separated profiles to run (default: all three)
//   VERIFY_EVIDENCE_DIR where the step log, container logs and Playwright
//                       results go (default: output/verify/web)
//   VERIFY_DOCKER_BUILD_FLAGS extra `docker build` flags for this machine

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { step } from "./lib/client.mjs";
import * as container from "./lib/docker.mjs";
import {
  checkLogs,
  redactText,
  withPlaywrightEvidence,
} from "./lib/evidence.mjs";

export const PROFILES = ["chromium-desktop", "chromium-pixel", "webkit-iphone"];

// Signing out stops the bridge, and the server's next command to it fails
// with this before the bridge restarts. It is harmless and happens once per
// sign-out; any other occurrence still fails the check.
const SIGN_OUT_LINE = /Failed to write command to bridge: Broken pipe/;

const root = resolve(process.env.VERIFY_EVIDENCE_DIR ?? "output/verify/web");
mkdirSync(root, { recursive: true });
const evidence = mkdtempSync(join(root, "run-"));
const stepLog = join(evidence, "steps.log");

const password = randomBytes(24).toString("base64url");
const secrets = [password];
const redact = (text) => redactText(text, secrets);
const log = (line) => {
  const text = redact(line);
  console.log(text);
  appendFileSync(stepLog, `${text}\n`);
};

const head = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
  encoding: "utf8",
}).trim();
const run = `verify-web-${head}-${randomBytes(3).toString("hex")}`;
const created = { containers: [], volumes: [], images: [] };

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

function playwright(profile, env) {
  return new Promise((done, fail) => {
    const child = spawn(
      "npx",
      [
        "--no-install",
        "playwright",
        "test",
        "--config",
        "apps/web/verify/verify.config.ts",
        "--project",
        profile,
      ],
      { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let rest = "";
    const print = (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) log(`  ${line}`);
    };
    child.stdout.on("data", print);
    child.stderr.on("data", print);
    child.on("error", fail);
    child.on("close", (code) => {
      if (rest) log(`  ${rest}`);
      if (code === 0) done();
      else fail(new Error(`Playwright exited ${code}; see the log above`));
    });
  });
}

async function profileRun(image, profile) {
  const name = `${run}-${profile}`;
  const volume = `${name}-data`;
  created.containers.push(name);
  created.volumes.push(volume);
  const port = await freePort();
  const started = await step(`start the ${profile} container`, log, () =>
    container.startContainer({ name, image, volume, password, port }),
  );
  await step(
    `the ${profile} container's HEALTHCHECK reports healthy`,
    log,
    () => container.waitHealthy(name),
  );
  await step(`the browser journeys pass on ${profile}`, log, () =>
    withPlaywrightEvidence(join(evidence, profile), secrets, (output) =>
      playwright(profile, {
        VERIFY_WEB_URL: started.url,
        VERIFY_WEB_PASSWORD: password,
        VERIFY_WEB_CONTAINER: name,
        VERIFY_WEB_OUTPUT: output,
      }),
    ),
  );
  await step(
    `SIGTERM stops the ${profile} container cleanly`,
    log,
    async () => {
      const result = await container.stop(name);
      if (result.exitCode !== 0)
        throw new Error(`exit code ${result.exitCode}`);
    },
  );
  await step(`the ${profile} container's logs are clean`, log, async () => {
    const text = redact(await container.logs(name));
    writeFileSync(join(evidence, `${profile}.log`), text);
    const signOutLines = text.match(new RegExp(SIGN_OUT_LINE, "g")) ?? [];
    if (signOutLines.length > 1) {
      throw new Error(`${signOutLines.length} broken pipes to the bridge`);
    }
    checkLogs(text, { allow: [SIGN_OUT_LINE] });
  });
}

async function main() {
  const wanted = (process.env.VERIFY_WEB_PROFILES ?? PROFILES.join(","))
    .split(",")
    .filter(Boolean);
  if (!wanted.length) throw new Error("no browser profiles selected");
  const unknown = wanted.filter((profile) => !PROFILES.includes(profile));
  if (unknown.length > 0) throw new Error(`unknown profiles: ${unknown}`);
  const image = process.env.VERIFY_IMAGE || `whatsapp-translator:${run}`;
  if (!process.env.VERIFY_IMAGE) {
    created.images.push(image);
    await step("build the production image", log, () =>
      container.buildImage({ tag: image, ref: null, log }),
    );
  }
  const failures = [];
  for (const profile of wanted) {
    try {
      await profileRun(image, profile);
    } catch {
      // A failure in one engine should not hide the other profiles' evidence.
      failures.push(profile);
    }
  }
  if (failures.length)
    throw new Error(`failed profiles: ${failures.join(", ")}`);
}

let cleaning = false;
async function cleanUp() {
  if (cleaning) return;
  cleaning = true;
  await container.remove(created).catch(() => {});
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    log(`web:verify interrupted by ${signal}`);
    try {
      await cleanUp();
    } finally {
      process.exit(130);
    }
  });
}

const startedAt = Date.now();
try {
  await main();
  log(`web:verify passed in ${Math.round((Date.now() - startedAt) / 1000)} s`);
} catch (error) {
  log(`web:verify FAILED at "${error.step ?? "setup"}": ${error.message}`);
  for (const name of created.containers) {
    const label = name.slice(run.length + 1);
    await container
      .logs(name)
      .then((text) =>
        writeFileSync(join(evidence, `${label}.log`), redact(text)),
      )
      .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await cleanUp();
}
