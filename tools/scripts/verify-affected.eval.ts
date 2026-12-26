import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { affectedTasks, APPLE_PROJECTS } from "./verify-affected.mjs";

// Runs the real Nx project graph to check that a change selects the verify jobs
// issue #138 expects. Each case lists jobs that must run and jobs that must
// not. A job that no project defines yet is left out of the comparison, so a
// case starts to count when its target is listed in IMPLEMENTED. verify.yml's `changes`
// job runs this, and so does `make verify-mapping`.

const ALL = ["website", "server", "wa-bridge", "web", "web-extension"]
  .concat(["ios", "ios-live", "tools-scripts"])
  .sort();

// Keep this list independent of Nx discovery. Removing or renaming a target
// must fail the check, even if Nx reports an empty affected set.
const IMPLEMENTED: string[] = [
  "ios",
  "ios-live",
  "website",
  "server",
  "wa-bridge",
  "web",
  "web-extension",
  "tools-scripts",
];

const CASES = [
  {
    files: ["docs/index.html"],
    runs: ["website"],
    skips: ALL.filter((task) => task !== "website"),
  },
  {
    files: ["docs/features/messaging.md"],
    runs: ["website"],
    skips: ALL.filter((task) => task !== "website"),
  },
  {
    files: ["README.md"],
    runs: ["website"],
    skips: ALL.filter((task) => task !== "website"),
  },
  {
    files: ["Dockerfile"],
    // wa-bridge too: its check builds the Dockerfile's go-builder stage.
    runs: ["server", "web", "web-extension", "wa-bridge"],
    skips: ["website", "ios", "ios-live", "tools-scripts"],
  },
  {
    files: ["apps/aws/scripts/run-server.sh"],
    runs: ["server"],
    skips: ["website", "ios"],
  },
  {
    files: ["apps/wa-bridge/send.go"],
    runs: ["wa-bridge", "server", "web", "web-extension", "ios-live"],
    skips: ["website", "ios"],
  },
  {
    files: ["fixtures/api/responses/status.json"],
    runs: ["server", "web", "ios-live"],
    skips: ["website", "ios", "wa-bridge"],
  },
  {
    files: ["apps/server/src/web/ai.rs"],
    runs: ["server", "web", "web-extension", "ios-live"],
    skips: ["ios", "website", "wa-bridge"],
  },
  {
    files: ["fixtures/bridge/events/qr.json"],
    runs: ["server", "wa-bridge"],
    skips: ["website", "ios"],
  },
  // The cases apple.yml checked before Nx chose its jobs.
  { files: ["apps/ios/README.md"], runs: ["ios"] },
  // CI always runs server:test, which compares the complete APNs fixture.
  // The separate server:verify deployment smoke does not read this file.
  {
    files: ["apps/ios/Fixtures/communication-notification.apns"],
    runs: ["ios"],
  },
  { files: ["apps/server/src/push.rs"], runs: ["server", "ios"] },
  { files: ["apps/ios/project.yml"], runs: ["ios", "ios-live"] },
  {
    files: ["apps/ios/WhatsAppTranslator/App/AppSession.swift"],
    runs: ["ios", "ios-live"],
    skips: ["website", "server", "web"],
  },
  { files: ["apps/web/public/sounds/tone.wav"], runs: ["ios", "ios-live"] },
  {
    files: [".github/workflows/apple.yml"],
    runs: ["ios", "ios-live", "tools-scripts"],
  },
  {
    files: ["apps/server/src/main.rs"],
    runs: ["server", "web", "web-extension"],
    skips: ["ios"],
  },
  // The extension's own sources feed its check, which rebuilds the bundle,
  // but not the image checks, which embed only the committed dist/.
  {
    files: ["libs/web-extension/src/app.ts"],
    runs: ["web-extension", "server"],
    skips: ["web", "wa-bridge", "website", "ios", "ios-live"],
  },
  // A web unit test changes no shipped file, so the image checks skip it.
  {
    files: ["apps/web/tests/app-js-regression.test.js"],
    runs: ["web"],
    skips: ["server", "wa-bridge", "website", "ios", "ios-live"],
  },
  { files: ["apps/web/src/App.tsx"], skips: ["ios", "ios-live"] },
  { files: ["AGENTS.md"], runs: [], skips: ALL },
  {
    files: [".github/workflows/ci.yml"],
    runs: ["tools-scripts"],
    skips: ["ios"],
  },
  ...[
    ".github/workflows/deploy.yml",
    ".github/workflows/new-check.yaml",
    "tools/scripts/merge-health.mjs",
    "scripts/check-file-size.sh",
    ".gitattributes",
    "lefthook.yml",
  ].map((file) => ({ files: [file], runs: ["tools-scripts"] })),
  {
    files: [".github/workflows/verify.yml"],
    runs: ALL.filter((task) => !task.startsWith("ios")),
    skips: ["ios", "ios-live"],
  },
];

const existing = affectedTasks({ all: true });

// The job ids under a workflow's top-level `jobs:` key.
const jobsOf = (name) => {
  const text = readFileSync(
    new URL(`../../.github/workflows/${name}`, import.meta.url),
    "utf8",
  );
  const jobs = text.split(/^jobs:\s*$/m)[1] ?? "";
  const section = jobs.split(/^\S/m)[0];
  return new Set(
    [...section.matchAll(/^ {2}([a-z0-9-]+):\s*$/gm)].map((match) => match[1]),
  );
};

test("Nx still discovers every implemented verify task", () => {
  assert.deepEqual(existing, [...IMPLEMENTED].sort());
});

test("every verify task has a job in its workflow", () => {
  const verifyJobs = jobsOf("verify.yml");
  const appleJobs = jobsOf("apple.yml");
  for (const task of existing) {
    const apple = APPLE_PROJECTS.some(
      (project) => task === project || task.startsWith(`${project}-`),
    );
    const [jobs, workflow] = apple
      ? [appleJobs, "apple.yml"]
      : [verifyJobs, "verify.yml"];
    assert.ok(jobs.has(task), `${workflow} has no job named ${task}`);
  }
  for (const task of existing) {
    assert.ok(ALL.includes(task), `add ${task} to ALL in this eval`);
  }
});

for (const { files, runs = [], skips = [] } of CASES) {
  test(`a change to ${files.join(", ")} selects the expected jobs`, () => {
    const selected = affectedTasks({ files });
    for (const task of runs.filter((task) => IMPLEMENTED.includes(task))) {
      assert.ok(selected.includes(task), `${task} should run: ${selected}`);
    }
    for (const task of skips) {
      assert.ok(!selected.includes(task), `${task} should not run`);
    }
  });
}
