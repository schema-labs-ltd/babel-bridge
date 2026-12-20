import assert from "node:assert/strict";
import { test } from "node:test";
import { checkIndex, checkTools } from "./verify-tooling.mjs";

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
