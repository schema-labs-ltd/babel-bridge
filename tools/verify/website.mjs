import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { freePort, runPlaywright } from "./lib/playwright.mjs";
import { redactText } from "./lib/evidence.mjs";

const root = resolve(
  process.env.VERIFY_EVIDENCE_DIR ?? "output/verify/website",
);
mkdirSync(root, { recursive: true });
const evidence = mkdtempSync(join(root, "run-"));
const log = (message) => {
  const safe = redactText(message, []);
  console.log(safe);
  appendFileSync(join(evidence, "steps.log"), safe + "\n");
};

function checkFonts() {
  const dir = "docs/assets/fonts";
  const digest = (name) =>
    createHash("sha256")
      .update(readFileSync(join(dir, name)))
      .digest("hex");
  const manifest = readdirSync(dir)
    .filter((name) => name.endsWith(".woff2") || name.endsWith("-OFL.txt"))
    .sort()
    .map((name) => digest(name) + "  " + name)
    .join("\n");
  if (
    !manifest ||
    manifest !== readFileSync(join(dir, "SHA256SUMS"), "utf8").trim()
  ) {
    throw new Error(
      "font files or licences differ from docs/assets/fonts/SHA256SUMS",
    );
  }
  log("Verified font and licence checksums");
}

// A broken local link is a release problem. A public website being offline
// should be visible without making this repository depend on its uptime.
function links(external) {
  const name = external ? "External links" : "Internal links and anchors";
  const options = external
    ? [
        "--scheme",
        "http",
        "--scheme",
        "https",
        "--exclude-all-private",
        "--timeout",
        "8",
        "--max-retries",
        "0",
        // Never exercise messaging, AI or push services during verification.
        "--exclude",
        String.raw`^https?://([^/]+\.)?(openai\.com|whatsapp\.com|push\.apple\.com)(/|$)`,
      ]
    : ["--offline", "--include-fragments=anchor-only"];
  const { status, stdout, error } = spawnSync(
    "lychee",
    ["--no-progress", "--format", "json", ...options, "docs/", "README.md"],
    {
      encoding: "utf8",
      timeout: 90_000,
      // Preserve network configuration, never forward GitHub or app tokens.
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(PATH|HOME|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(
            key,
          ),
        ),
      ),
    },
  );
  if (error?.code === "ENOENT")
    throw new Error("website:verify requires lychee 0.24.2 on PATH");
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    if (external && error?.code === "ETIMEDOUT") {
      log("::warning::External link check timed out");
      return;
    }
    throw new Error(name + " produced no readable lychee report");
  }
  const { successful, errors, timeouts } = report;
  log(`${name}: ${successful} OK, ${errors} errors, ${timeouts} timeouts`);
  for (const failures of [report.error_map, report.timeout_map]) {
    for (const [source, entries] of Object.entries(failures ?? {})) {
      for (const { url, span } of entries) {
        // Omit query strings and credentials from diagnostics.
        const target = new URL(url);
        const where =
          target.protocol === "file:"
            ? target.pathname.replace(process.cwd() + "/", "") + target.hash
            : target.origin + target.pathname;
        log(`${source}:${span?.line ?? "?"} ${where}`);
      }
    }
  }
  if (status !== 0 || errors || timeouts) {
    if (external)
      log(
        "::warning::Some external links could not be reached. See the website evidence.",
      );
    else throw new Error("failed internal link or anchor check");
  }
}

const started = Date.now();
try {
  checkFonts();
  links(false);
  links(true);
  const port = await freePort();
  await runPlaywright({
    config: "tools/verify/website.config.ts",
    env: { VERIFY_WEBSITE_PORT: String(port) },
    destination: join(evidence, "playwright"),
    outputVariable: "VERIFY_WEBSITE_OUTPUT",
    secrets: [],
    log,
  });
  log(
    `website:verify passed in ${Math.round((Date.now() - started) / 1000)} s`,
  );
} catch (error) {
  log(`website:verify failed: ${error.message}`);
  process.exitCode = 1;
}
