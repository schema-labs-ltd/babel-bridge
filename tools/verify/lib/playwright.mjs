import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { withPlaywrightEvidence } from "./evidence.mjs";

// A free loopback port for a container that must keep its address across a restart.
export function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

// A failed assertion can include a bare session token in the reporter output.
// Collect the report and traces together in private temporary storage. Only
// publish them once every secret identified in any file is redacted throughout.
export async function runPlaywright({
  config,
  project,
  env,
  log,
  destination,
  outputVariable,
  secrets,
}) {
  const args = ["--no-install", "playwright", "test", "--config", config];
  if (project) args.push("--project", project);
  const report = "playwright.log";
  try {
    await withPlaywrightEvidence(destination, secrets, async (scratch) => {
      const fd = openSync(join(scratch, report), "wx", 0o600);
      try {
        await new Promise((done, fail) => {
          const child = spawn("npx", args, {
            env: {
              ...process.env,
              ...env,
              [outputVariable]: join(scratch, "results"),
            },
            stdio: ["ignore", fd, fd],
          });
          child.once("error", fail);
          child.once("close", (code) => {
            if (code === 0) done();
            else fail(new Error(`Playwright exited ${code}`));
          });
        });
      } finally {
        closeSync(fd);
      }
    });
  } finally {
    const path = join(destination, report);
    if (existsSync(path)) log(readFileSync(path, "utf8").trimEnd());
  }
}
