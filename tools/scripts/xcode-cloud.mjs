// App Store Connect is read-only here. The separate GitHub job receives just
// commit SHAs, states, short descriptions and links to builds.
import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const base = "https://api.appstoreconnect.apple.com";
const bundle = "com.vultuk.whatsapptranslator";
const workflow = "Main – TestFlight (internal)";

function requireValid(condition) {
  if (!condition)
    throw new Error("Unexpected Xcode Cloud configuration or response");
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

// A short-lived team key token scoped to one GET route. App Store Connect
// uses the fixed-width r || s signature encoding for ES256.
function token(path, credentials) {
  const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY } = credentials;
  requireValid(ASC_KEY_ID && ASC_ISSUER_ID && ASC_PRIVATE_KEY);
  const key = createPrivateKey(ASC_PRIVATE_KEY);
  requireValid(key.asymmetricKeyDetails?.namedCurve === "prime256v1");
  const iat = Math.floor(Date.now() / 1000) - 30;
  const header = encode({ alg: "ES256", kid: ASC_KEY_ID, typ: "JWT" });
  const claims = encode({
    iss: ASC_ISSUER_ID,
    iat,
    exp: iat + 600,
    aud: "appstoreconnect-v1",
    scope: ["GET " + path],
  });
  const content = header + "." + claims;
  const signature = sign("sha256", Buffer.from(content), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return content + "." + signature.toString("base64url");
}

function id(item, type) {
  requireValid(
    item?.type === type &&
      typeof item.id === "string" &&
      /^[a-zA-Z0-9-]+$/.test(item.id),
  );
  return item.id;
}

async function* lookupBuilds(commits, credentials, request) {
  async function* pages(path, params) {
    const jwt = token(path, credentials);
    let next = base + path + "?" + new URLSearchParams(params);
    const seen = new Set();
    while (next) {
      const url = new URL(next, base);
      requireValid(
        url.origin === base &&
          url.pathname === path &&
          !url.username &&
          !url.password &&
          !seen.has(url.href) &&
          seen.size < 10,
      );
      seen.add(url.href);
      const response = await request(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { authorization: "Bearer " + jwt, accept: "application/json" },
      });
      // No exception, response text, request headers or private API data
      // crosses the boundary to the reporting job.
      requireValid(response.ok);
      const page = await response.json();
      yield page;
      next = page.links?.next;
    }
  }

  async function one(path, params) {
    const { value } = await pages(path, params).next();
    requireValid(!value.links?.next);
    if (!Array.isArray(value.data)) return value.data;
    requireValid(value.data.length === 1);
    return value.data[0];
  }

  const app = await one("/v1/apps", {
    "filter[bundleId]": bundle,
    "fields[apps]": "bundleId",
    limit: 2,
  });
  const appId = id(app, "apps");
  requireValid(/^\d+$/.test(appId) && app.attributes?.bundleId === bundle);
  const product = await one("/v1/apps/" + appId + "/ciProduct", {
    "fields[ciProducts]": "name",
  });
  const productId = id(product, "ciProducts");
  const matches = [];
  for await (const { data } of pages(
    "/v1/ciProducts/" + productId + "/workflows",
    { "fields[ciWorkflows]": "name,isEnabled", limit: 100 },
  )) {
    matches.push(
      ...data.filter(
        (w) => w.attributes?.name === workflow && w.attributes.isEnabled,
      ),
    );
  }
  requireValid(matches.length === 1);
  const workflowId = id(matches[0], "ciWorkflows");
  // Descending order matters when a failed build is rebuilt for the same
  // commit. Use the newest matching run, even if it hasn't finished.
  for await (const { data, included = [] } of pages(
    "/v1/ciWorkflows/" + workflowId + "/buildRuns",
    {
      sort: "-number",
      limit: 100,
      include: "sourceBranchOrTag",
      "fields[ciBuildRuns]":
        "number,sourceCommit,sourceBranchOrTag,isPullRequestBuild,executionProgress,completionStatus",
      "fields[scmGitReferences]": "canonicalName,kind",
    },
  )) {
    const branches = new Set(
      included
        .filter(
          (ref) =>
            ref.type === "scmGitReferences" &&
            ref.attributes?.kind === "BRANCH" &&
            ref.attributes.canonicalName === "refs/heads/main",
        )
        .map((ref) => ref.id),
    );
    for (const run of data) {
      const attr = run.attributes;
      const sha = attr?.sourceCommit?.commitSha;
      if (
        !commits.has(sha) ||
        attr.isPullRequestBuild !== false ||
        !branches.has(run.relationships?.sourceBranchOrTag?.data?.id)
      )
        continue;
      const buildId = id(run, "ciBuildRuns");
      requireValid(Number.isSafeInteger(attr.number) && attr.number > 0);
      commits.delete(sha);
      yield [
        sha,
        {
          number: attr.number,
          progress: attr.executionProgress,
          result: attr.completionStatus,
          target_url:
            "https://appstoreconnect.apple.com/apps/" +
            appId +
            "/ci/builds/" +
            buildId,
        },
      ];
      if (!commits.size) return;
    }
  }
}

export function buildStatus(revision, build) {
  const { sha, expired } = revision;
  const link = build ? { target_url: build.target_url } : {};
  const label = build ? "Xcode Cloud build " + build.number : "Xcode Cloud";
  if (revision.manual && !build) {
    return {
      sha,
      state: "error",
      description:
        "No matching internal TestFlight build found. Check the main commit and try again.",
    };
  }
  if (build?.progress === "COMPLETE") {
    if (build.result === "SUCCEEDED") {
      return {
        sha,
        ...link,
        state: "success",
        description: label + " succeeded",
      };
    }
    if (["FAILED", "ERRORED", "CANCELED", "SKIPPED"].includes(build.result)) {
      return {
        sha,
        ...link,
        state: "failure",
        description: label + " " + build.result.toLowerCase(),
      };
    }
    return {
      sha,
      ...link,
      state: "error",
      description: label + " returned an unknown result",
    };
  }
  if (expired)
    return {
      sha,
      ...link,
      state: "error",
      description:
        "No completed Xcode Cloud build confirmed in the reporting window",
    };
  return {
    sha,
    ...link,
    state: "pending",
    description: build
      ? label + " in progress"
      : "Waiting for the internal TestFlight build",
  };
}

export async function readStatuses(revisions, credentials, request = fetch) {
  requireValid(
    Array.isArray(revisions) &&
      revisions.length > 0 &&
      revisions.every(
        (r) => /^[a-f0-9]{40}$/.test(r.sha) && typeof r.expired === "boolean",
      ),
  );
  // A timeout or page limit is inconclusive only for commits we have not
  // seen. A confirmed run on an earlier page is still authoritative.
  const builds = new Map();
  const remaining = new Set(revisions.map((r) => r.sha));
  let incomplete = false;
  try {
    for await (const [sha, build] of lookupBuilds(
      remaining,
      credentials,
      request,
    )) {
      builds.set(sha, build);
    }
  } catch {
    incomplete = true;
  }
  return revisions.map((revision) => {
    if (incomplete && !builds.has(revision.sha))
      return {
        sha: revision.sha,
        state: "error",
        description:
          "Could not read Xcode Cloud. Check release-read access and workflow settings.",
      };
    return buildStatus(revision, builds.get(revision.sha));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const reports = await readStatuses(
    JSON.parse(process.env.REVISIONS),
    process.env,
  );
  if (reports.some((report) => report.state === "error")) {
    console.warn(
      "::warning::An Xcode Cloud result could not be confirmed. Check the commit status and release-read.",
    );
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    "reports=" + JSON.stringify(reports) + "\n",
  );
}
