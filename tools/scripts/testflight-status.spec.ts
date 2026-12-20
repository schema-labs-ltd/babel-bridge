import assert from "node:assert/strict";
import { test } from "node:test";
import { selectRevisions, publishStatuses } from "./testflight-status.mjs";

const sha = "a".repeat(40);
const other = "b".repeat(40);
const now = Date.parse("2026-12-01T14:00:00Z");
const context = {
  eventName: "schedule",
  repo: { owner: "org", repo: "sample" },
  sha,
};
const statusName = "xcode-cloud / testflight";
const target_url =
  "https://appstoreconnect.apple.com/apps/123/ci/builds/ABC-00";
const success = {
  sha,
  state: "success",
  description: "Xcode Cloud build 41 succeeded",
  target_url,
};
function push(commit: string, ageMinutes: number) {
  return {
    head_branch: "main",
    event: "push",
    head_sha: commit,
    created_at: new Date(now - ageMinutes * 60000).toISOString(),
  };
}

function mock(
  runs: object[] = [],
  previous: Record<string, object> = {},
  missing = false,
) {
  const writes: object[] = [];
  const warnings: string[] = [];
  const queries: object[] = [];
  async function paginate(_: unknown, query: object) {
    queries.push(query);
    return runs;
  }
  paginate.iterator = async function* (_: unknown, { ref }: { ref: string }) {
    yield { data: [{ context: "unrelated" }] };
    yield {
      data: previous[ref] ? [{ ...previous[ref], context: statusName }] : [],
    };
  };
  const core = { warning: (value: string) => warnings.push(value) };
  const github = {
    paginate,
    rest: {
      actions: { listWorkflowRuns: "runs" },
      repos: {
        listCommitStatusesForRef: "statuses",
        async getEnvironment({
          environment_name,
        }: {
          environment_name: string;
        }) {
          assert.equal(environment_name, "release-read");
          if (missing) throw { status: 404 };
        },
        async createCommitStatus(data: object) {
          writes.push(data);
        },
      },
    },
  };
  return { github, core, writes, warnings, queries };
}

test("selects the merge on push and leaves an absent environment untouched", async () => {
  for (const missing of [false, true]) {
    const { github, core, warnings, queries } = mock([], {}, missing);
    const selected = await selectRevisions(
      github,
      { ...context, eventName: "push" },
      core,
      "",
      now,
    );
    assert.deepEqual(selected, missing ? [] : [{ sha, expired: false }]);
    assert.equal(queries.length, 0);
    assert.equal(warnings.length, missing ? 1 : 0);
  }
});

test("polls each relevant push for three hours, then finalises a pending status only", async () => {
  const stale = "c".repeat(40);
  const { github, core, queries } = mock(
    [
      push(sha, 179),
      push(other, 180),
      push(stale, 240),
      { ...push("d".repeat(40), 12), event: "pull_request" },
      { ...push("e".repeat(40), 3), head_branch: "feature" },
      push("malformed", 88),
    ],
    { [other]: { state: "pending" }, [stale]: { state: "success" } },
  );
  const eligible = await selectRevisions(github, context, core, "", now);
  assert.deepEqual(eligible, [
    { sha, expired: false },
    { sha: other, expired: true },
  ]);
  assert.deepEqual(queries, [
    {
      ...context.repo,
      workflow_id: "xcode-cloud-status.yml",
      branch: "main",
      event: "push",
      created: ">=2026-11-30T14:00:00.000Z",
      per_page: 100,
    },
  ]);
});

test("a manual check is restricted to a full SHA with a main CI push", async () => {
  const { github, core, queries } = mock([push(sha, 5)]);
  const manual = { ...context, eventName: "workflow_dispatch" };
  await assert.rejects(selectRevisions(github, manual, core, "main", now));
  await assert.rejects(selectRevisions(github, manual, core, other, now));
  assert.deepEqual(await selectRevisions(github, manual, core, sha, now), [
    { sha, expired: false, manual: true },
  ]);
  assert.deepEqual(queries.at(-1), {
    ...context.repo,
    workflow_id: "ci.yml",
    head_sha: sha,
    branch: "main",
    event: "push",
    per_page: 100,
  });
});

test("posts a changed build result once, without overwriting a known result on API errors", async () => {
  const { github, writes } = mock([], { [other]: success });
  await publishStatuses(
    github,
    context.repo,
    [{ sha }, { sha: other }],
    [success, { ...success, sha: other }],
  );
  assert.deepEqual(writes, [
    { ...context.repo, ...success, context: statusName },
  ]);
  for (const state of ["pending", "error"]) {
    await publishStatuses(
      github,
      context.repo,
      [{ sha: other }],
      [{ sha: other, state, description: "unavailable" }],
    );
  }
  assert.equal(writes.length, 1);
  const retry = {
    sha: other,
    state: "pending",
    description: "Xcode Cloud build 42 in progress",
    target_url: target_url + "A",
  };
  await publishStatuses(github, context.repo, [{ sha: other }], [retry]);
  assert.equal(writes.length, 2);
});

test("does not write invalid results, unrelated SHAs or non-Apple URLs", async () => {
  const { github, writes } = mock();
  for (const data of [
    { sha: other },
    { state: "unknown" },
    { description: "" },
    { target_url: "" },
    { target_url: "https://other.example/" },
  ]) {
    await assert.rejects(
      publishStatuses(
        github,
        context.repo,
        [{ sha }],
        [{ ...success, ...data }],
      ),
    );
  }
  await assert.rejects(publishStatuses(github, context.repo, [{ sha }], []));
  assert.equal(writes.length, 0);
});

test("a newer run with an unknown result supersedes a previous green build", async () => {
  const { github, writes } = mock([], { [sha]: success });
  const issue = {
    sha,
    state: "error",
    description: "Xcode Cloud build 42 returned an unknown result",
    target_url: target_url + "2",
  };
  await publishStatuses(github, context.repo, [{ sha }], [issue]);
  assert.deepEqual(writes, [
    { ...context.repo, ...issue, context: statusName },
  ]);
});
