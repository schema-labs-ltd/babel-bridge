import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { buildStatus, readStatuses } from "./xcode-cloud.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
});
const creds = {
  ASC_KEY_ID: "test-id",
  ASC_ISSUER_ID: "test-issuer",
  ASC_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
};
const sha = "a".repeat(40);
const other = "b".repeat(40);
const revision = { sha, expired: false };
const workflow = {
  type: "ciWorkflows",
  id: "w1",
  attributes: { name: "Main – TestFlight (internal)", isEnabled: true },
};
const buildPath = "/v1/ciWorkflows/w1/buildRuns";
const origin = "https://api.appstoreconnect.apple.com";
const included = [
  {
    type: "scmGitReferences",
    id: "branch",
    attributes: { kind: "BRANCH", canonicalName: "refs/heads/main" },
  },
  {
    type: "scmGitReferences",
    id: "feature",
    attributes: { kind: "BRANCH", canonicalName: "refs/heads/feature" },
  },
  {
    type: "scmGitReferences",
    id: "tag",
    attributes: { kind: "TAG", canonicalName: "refs/heads/main" },
  },
];

function run(number: number, attrs: object = {}, branch = "branch") {
  return {
    type: "ciBuildRuns",
    id: "run-" + number,
    attributes: {
      number,
      sourceCommit: { commitSha: sha },
      isPullRequestBuild: false,
      executionProgress: "COMPLETE",
      completionStatus: "SUCCEEDED",
      ...attrs,
    },
    relationships: {
      sourceBranchOrTag: { data: { type: "scmGitReferences", id: branch } },
    },
  };
}

function apple(first: object, overrides: Record<string, object> = {}) {
  const calls: string[] = [];
  const pages: Record<string, object> = {
    "/v1/apps": {
      data: [
        {
          type: "apps",
          id: "123",
          attributes: { bundleId: "com.vultuk.whatsapptranslator" },
        },
      ],
    },
    "/v1/apps/123/ciProduct": { data: { type: "ciProducts", id: "p1" } },
    "/v1/ciProducts/p1/workflows": {
      data: [
        {
          ...workflow,
          attributes: { ...workflow.attributes, isEnabled: false },
        },
        workflow,
      ],
    },
    [buildPath]: first,
    ...overrides,
  };
  async function request(url: URL, options: RequestInit) {
    calls.push(url.href);
    assert.equal(url.origin, origin);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    const auth = new Headers(options.headers).get("authorization")!;
    assert.ok(auth.startsWith("Bearer "));
    const [header, body, signature] = auth.slice(7).split(".");
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
      kid: "test-id",
      typ: "JWT",
      alg: "ES256",
    });
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    assert.deepEqual(payload.scope, ["GET " + url.pathname]);
    assert.equal(payload.aud, "appstoreconnect-v1");
    assert.equal(payload.iss, "test-issuer");
    assert.equal(payload.exp - payload.iat, 600);
    assert.ok(
      verify(
        "sha256",
        Buffer.from(header + "." + body),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    );
    const page = pages[url.pathname + (url.searchParams.get("cursor") ?? "")];
    assert.ok(page);
    return Response.json(page);
  }
  return { request, calls };
}

test("looks up the app, enabled workflow and exact main commit with scoped GETs", async () => {
  const { request, calls } = apple({
    data: [
      run(40, { sourceCommit: { commitSha: other } }),
      run(39, { isPullRequestBuild: true }),
      run(38, {}, "tag"),
      run(37, {}, "feature"),
      run(36),
      run(35, { completionStatus: "FAILED" }),
    ],
    included,
  });
  const [status] = await readStatuses([revision], creds, request);
  assert.equal(
    new URL(calls[0]).searchParams.get("filter[bundleId]"),
    "com.vultuk.whatsapptranslator",
  );
  assert.equal(new URL(calls[3]).searchParams.get("sort"), "-number");
  assert.equal(
    new URL(calls[3]).searchParams.get("include"),
    "sourceBranchOrTag",
  );
  assert.deepEqual(status, {
    sha,
    state: "success",
    description: "Xcode Cloud build 36 succeeded",
    target_url: "https://appstoreconnect.apple.com/apps/123/ci/builds/run-36",
  });
});

test("tracks multiple pushes, a pending rebuild and a failed build on page two", async () => {
  const { request, calls } = apple(
    {
      data: [
        run(42, { executionProgress: "RUNNING", completionStatus: null }),
        run(41),
      ],
      included,
      links: { next: origin + buildPath + "?cursor=more" },
    },
    {
      [buildPath + "more"]: {
        data: [
          run(40, {
            sourceCommit: { commitSha: other },
            completionStatus: "FAILED",
          }),
        ],
        included,
      },
    },
  );
  const statuses = await readStatuses(
    [revision, { sha: other, expired: false }],
    creds,
    request,
  );
  assert.equal(calls.length, 5);
  assert.equal(statuses[0].state, "pending");
  assert.match(statuses[0].description, /42/);
  assert.equal(statuses[1].state, "failure");
  assert.match(statuses[1].target_url, /run-40$/);
});

test("a nonmatching build stays pending until the deadline and never counts as shipped", async () => {
  const { request } = apple({
    data: [run(7, { isPullRequestBuild: true }), run(6, {}, "feature")],
    included,
  });
  assert.equal(
    (await readStatuses([revision], creds, request))[0].state,
    "pending",
  );
  const expired = { ...revision, expired: true };
  const manual = { ...revision, manual: true };
  assert.equal(
    (await readStatuses([manual], creds, request))[0].state,
    "error",
  );
  assert.equal(
    buildStatus(manual, { progress: "RUNNING", number: 42 }).state,
    "pending",
  );
  assert.equal(
    (await readStatuses([expired], creds, request))[0].state,
    "error",
  );
  assert.equal(
    buildStatus(expired, { progress: "RUNNING", number: 5 }).state,
    "error",
  );
  for (const result of ["ERRORED", "CANCELED", "SKIPPED"]) {
    assert.equal(
      buildStatus(revision, { progress: "COMPLETE", result, number: 8 }).state,
      "failure",
    );
  }
  assert.equal(
    buildStatus(revision, {
      progress: "COMPLETE",
      result: "UNKNOWN",
      number: 9,
    }).state,
    "error",
  );
});

test("rejects cross-origin pagination, route changes and loops before forwarding a token", async () => {
  for (const next of [
    "https://other.example.org" + buildPath,
    origin + "/v1/apps",
    origin + buildPath + "?cursor=more",
  ]) {
    const page = { data: [], links: { next } };
    const { request, calls } = apple(page, { [buildPath + "more"]: page });
    const [result] = await readStatuses([revision], creds, request);
    assert.equal(result.state, "error");
    assert.equal(calls.length, next.endsWith("more") ? 5 : 4);
  }
});

test("a later page failure only affects commits without a confirmed build", async () => {
  const { request } = apple({
    data: [run(41)],
    included,
    links: { next: origin + buildPath + "?cursor=unavailable" },
  });
  const [done, missing] = await readStatuses(
    [revision, { sha: other, expired: false }],
    creds,
    request,
  );
  assert.equal(done.state, "success");
  assert.equal(missing.state, "error");
});

test("missing credentials, ambiguous workflows and Apple errors cannot yield success or expose data", async () => {
  const { request, calls } = apple(
    { data: [], included },
    {
      "/v1/ciProducts/p1/workflows": { data: [workflow, workflow] },
    },
  );
  assert.equal((await readStatuses([revision], {}, request))[0].state, "error");
  assert.equal(calls.length, 0);
  assert.equal(
    (await readStatuses([revision], creds, request))[0].state,
    "error",
  );
  for (const fail of [
    async () => {
      throw new Error("sensitive");
    },
    async () => new Response("sensitive", { status: 403 }),
  ]) {
    const [status] = await readStatuses([revision], creds, fail);
    assert.equal(status.state, "error");
    assert.doesNotMatch(
      JSON.stringify(status),
      /sensitive|test-id|test-issuer/,
    );
  }
  await assert.rejects(
    readStatuses([{ sha: "HEAD", expired: false }], creds, request),
  );
});
