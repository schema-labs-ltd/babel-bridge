import assert from "node:assert/strict";
import { test } from "node:test";
import { checkIndex, checkTools, reportOutput } from "./verify-tooling.mjs";

const env = { GITHUB_REPOSITORY: "example/test", GITHUB_TOKEN: "test-only" };
const paths = [
  ".github/workflows/ci.yml",
  ".github/workflows/check.yaml",
  "a file\nwith whitespace",
  "test.yml",
];

test("the check covers tracked workflows, the entire index and a read-only merge report", () => {
  const events: string[] = [];
  const commands: string[] = [];
  function run(
    command: string,
    args: string[],
    extra?: Record<string, string>,
  ) {
    commands.push(command);
    if (command !== process.execPath)
      assert.equal(extra?.GITHUB_TOKEN, undefined);
    if (command === "git") {
      assert.deepEqual(args, ["ls-files", "-z"]);
      return paths.join("\0") + "\0";
    }
    if (command === "actionlint") assert.deepEqual(args, paths.slice(0, 2));
    if (command === "scripts/check-file-size.sh") {
      assert.deepEqual(args, paths);
      assert.deepEqual(extra, {
        MAX_FILE_TOKENS: "5000",
        GIT_LITERAL_PATHSPECS: "1",
      });
    }
    if (command === process.execPath) {
      assert.deepEqual(args, ["tools/scripts/merge-health.mjs", "--dry-run"]);
      assert.deepEqual(extra, env);
      return "| PRs merged | 0 |\n- untrusted title from GitHub";
    }
    return "";
  }
  checkTools(run, (line: string) => events.push(line), env);
  assert.deepEqual(commands, [
    "git",
    "actionlint",
    "scripts/check-file-size.sh",
    process.execPath,
  ]);
  assert.match(events.at(-1)!, /weekly report: 0/);
  assert.doesNotMatch(events.join("\n"), /test-only|untrusted/);
});

test("checks every batch and fails on an unexpected size hook warning", () => {
  const files = Array.from({ length: 237 }, (_, i) => "path" + i);
  const inputs: string[] = [];
  checkIndex(files, (_: string, args: string[]) => {
    inputs.push(...args);
    return "";
  });
  assert.deepEqual(inputs, files);
  assert.throws(() => checkIndex(paths, () => "oversized"), /Unexpected/);
  assert.throws(() => checkIndex([], () => ""), /No tracked/);
});

test("missing workflows, GitHub configuration, invalid reports and tool failures block verification", () => {
  const noop = () => {};
  const empty = (command: string) =>
    command === "git" ? paths.join("\0") : "";
  assert.throws(
    () => checkTools(() => "test.yml", noop, env),
    /No tracked GitHub/,
  );
  assert.throws(() => checkTools(empty, noop, {}), /GITHUB_TOKEN/);
  assert.throws(() => checkTools(empty, noop, env), /no merge report/);
  for (const failing of [
    "actionlint",
    "scripts/check-file-size.sh",
    process.execPath,
  ]) {
    assert.throws(
      () =>
        checkTools(
          (command: string) => {
            if (command === failing) throw new Error("tool failed");
            return empty(command);
          },
          noop,
          env,
        ),
      /tool failed/,
    );
  }
});

test("only fixed merge read diagnostics reach verification evidence", () => {
  function evidence(stderr: string, error?: Error) {
    const events: string[] = [];
    const log = (message: string) => events.push(message);
    try {
      checkTools(
        (command: string) => {
          if (command === "git") return paths.join("\0");
          if (command === process.execPath)
            return reportOutput({
              status: 1,
              stdout: "private PR subject",
              stderr,
              error,
            });
          return "";
        },
        log,
        env,
      );
    } catch (failure) {
      assert.ok(failure instanceof Error);
      log("Failed. " + failure.message);
    }
    const lines = events.join("\n");
    assert.doesNotMatch(
      lines,
      /private|test-only|::|https:|header|comment body/,
    );
    return events.at(-1);
  }

  for (const detail of [
    "search: HTTP 403",
    "reviews: HTTP 503",
    "batch: timeout",
    "batch: GraphQL error",
    "comments: network error",
    "search: incomplete result",
    "batch: invalid response",
  ]) {
    const [operation, reason] = detail.split(": ");
    assert.equal(
      evidence("merge-health failed: " + detail + "\n"),
      `Failed. Merge report failed during ${operation} (${reason}).`,
    );
  }

  const allowed = "merge-health failed: batch: HTTP 503";
  for (const message of [
    allowed + " private header",
    "::error::" + allowed,
    allowed + "\ncomment body",
    "merge-health failed: https://example.invalid: HTTP 500",
    "merge-health failed: batch: HTTP 999",
    "merge-health failed: batch: test-only",
    "merge-health failed: comment: HTTP 404",
  ]) {
    assert.equal(
      evidence(message),
      "Failed. Merge report failed. Check read access to pull requests and issues.",
    );
  }
  assert.equal(
    evidence(
      allowed,
      Object.assign(new Error("private"), { code: "ETIMEDOUT" }),
    ),
    "Failed. Merge report timed out.",
  );
  assert.equal(
    reportOutput({
      status: 0,
      error: undefined,
      stdout: "ok",
      stderr: "private",
    }),
    "ok",
  );
});
