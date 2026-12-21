import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// The hook checks the index. Running it across the index in the merge queue
// catches oversized files even if someone committed without Lefthook. The
// main branch had zero violations when this check was introduced.
export function checkIndex(paths, run) {
  if (!paths.length) throw new Error("No tracked files found");
  // Keep argv well below the OS limit and pass file names verbatim.
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    const output = run("scripts/check-file-size.sh", batch, {
      MAX_FILE_TOKENS: "5000",
      GIT_LITERAL_PATHSPECS: "1",
    });
    if (output.trim())
      throw new Error("Unexpected output from the file size check");
  }
}

export function checkTools(run, log, env) {
  const paths = run("git", ["ls-files", "-z"]).split("\0").filter(Boolean);
  const workflows = paths.filter((path) =>
    /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path),
  );
  if (!workflows.length) throw new Error("No tracked GitHub workflows found");
  log("Checking " + workflows.length + " workflows with actionlint");
  run("actionlint", workflows);

  log("Checking " + paths.length + " tracked files against the size limit");
  checkIndex(paths, run);

  log("Running the weekly merge report in read-only mode");
  const { GITHUB_TOKEN, GITHUB_REPOSITORY } = env;
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) {
    throw new Error(
      "Set GITHUB_TOKEN (read only) and GITHUB_REPOSITORY to check the live merge report",
    );
  }
  const report = run(
    process.execPath,
    ["tools/scripts/merge-health.mjs", "--dry-run"],
    { GITHUB_TOKEN, GITHUB_REPOSITORY },
  );
  // Never copy titles, responses or credentials into the evidence.
  const count = report.match(/^\| PRs merged \| (\d+) \|$/m)?.[1];
  if (count === undefined)
    throw new Error("The dry run returned no merge report");
  log("Passed. Merged PRs in the weekly report: " + count + ".");
}

// Only a complete diagnostic in the read-only child's vocabulary may
// reach checks.txt. Never echo arbitrary stderr, even on a spawn error.
export function reportOutput({ status, error, stdout, stderr }) {
  if (!error && status === 0) return stdout;
  if (error?.code === "ETIMEDOUT") throw new Error("Merge report timed out.");
  const safe =
    /^merge-health failed: (search|batch|reviews|comments|issues): (HTTP [1-5]\d{2}|timeout|network error|invalid response|incomplete result|GraphQL error)\r?\n?$/.exec(
      stderr,
    );
  if (!error && safe)
    throw new Error(`Merge report failed during ${safe[1]} (${safe[2]}).`);
  throw new Error(
    "Merge report failed. Check read access to pull requests and issues.",
  );
}

function run(command, args, extra = {}) {
  const env = { ...process.env };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GITHUB_STEP_SUMMARY;
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (command === process.execPath)
    return reportOutput({ status, error, stdout, stderr });
  if (error) throw new Error(command + " failed to run (" + error.code + ")");
  if (
    status !== 0 ||
    (command === "scripts/check-file-size.sh" && stderr.trim())
  ) {
    // Keep GitHub workflow commands in untrusted file names inert.
    for (const line of (stdout + stderr).trim().split("\n"))
      console.error("  | " + line);
    throw new Error(command + " failed");
  }
  return stdout;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.env.VERIFY_EVIDENCE_DIR || "output/verify/tools-scripts";
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "checks.txt");
  writeFileSync(path, "");
  function log(message) {
    console.log(message);
    appendFileSync(path, message + "\n");
  }
  try {
    checkTools(run, log, process.env);
  } catch (error) {
    log("Failed. " + error.message);
    process.exitCode = 1;
  }
}
