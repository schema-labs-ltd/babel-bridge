import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codexReviewedCommit,
  diagnostic,
  ISSUE_TITLE,
  runReport,
  formatReport,
  isRevert,
  median,
  reviewRounds,
  summarise,
} from "./merge-health.mjs";

const codex = (commit_id: string) => ({
  user: { login: "chatgpt-codex-connector[bot]" },
  commit_id,
});
const codexSummary = (sha: string | null, status = "completed") => ({
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":${JSON.stringify(sha)},"status":"${status}"}} -->\n\n## Codex Review Summary`,
});

const pr = (
  number: number,
  overrides: Partial<{
    title: string;
    hours: number;
    rounds: number;
  }> = {},
) => {
  const created = Date.parse("2026-10-20T09:00:00Z");
  return {
    number,
    title: overrides.title ?? `feat: change ${number}`,
    created_at: new Date(created).toISOString(),
    merged_at: new Date(
      created + (overrides.hours ?? 1) * 3_600_000,
    ).toISOString(),
    rounds: overrides.rounds ?? 1,
  };
};

test("spots reverts by their title", () => {
  assert.equal(isRevert('Revert "feat(web): add topics"'), true);
  assert.equal(isRevert("revert: undo widget change"), true);
  assert.equal(isRevert("fix: handle reverted edits"), false);
});

test("takes the median of odd and even lists", () => {
  assert.equal(median([]), null);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("counts one round per commit Codex reviewed", () => {
  const reviews = [
    codex("a"),
    codex("a"),
    codex("b"),
    { user: { login: "vultuk" }, commit_id: "c" },
  ];
  assert.equal(reviewRounds(reviews, []), 2);
});

test("counts a clean Codex run from its summary comment", () => {
  assert.equal(
    codexReviewedCommit([{ body: "hello" }, codexSummary("c")]),
    "c",
  );
  assert.equal(reviewRounds([codex("a"), codex("c")], [codexSummary("c")]), 2);
  assert.equal(reviewRounds([codex("a")], [codexSummary("b")]), 2);
  assert.equal(reviewRounds([], [codexSummary(null)]), 0);
  assert.equal(reviewRounds([], [codexSummary("d", "running")]), 0);
});

test("summarises the week and lists PRs over three rounds, worst first", () => {
  const summary = summarise([
    pr(1, { hours: 2, rounds: 1 }),
    pr(2, { hours: 10, rounds: 5 }),
    pr(3, { title: 'Revert "feat: change 1"', hours: 1, rounds: 0 }),
    pr(4, { hours: 4, rounds: 4 }),
  ]);

  assert.equal(summary.merged, 4);
  assert.deepEqual(
    summary.reverts.map((p: { number: number }) => p.number),
    [3],
  );
  assert.equal(summary.medianHours, 3);
  assert.equal(summary.medianRounds, 2.5);
  assert.equal(summary.totalRounds, 10);
  assert.deepEqual(
    summary.overLimit.map((p: { number: number }) => p.number),
    [2, 4],
  );
});

test("formats an empty week without failing", () => {
  const report = formatReport(summarise([]), {
    since: new Date("2026-10-19T08:00:00Z"),
    until: new Date("2026-10-26T08:00:00Z"),
  });

  assert.ok(report.includes("## Merge health, 2026-10-19 to 2026-10-26"));
  assert.ok(report.includes("| PRs merged | 0 |"));
  assert.ok(report.includes("| Median hours open to merge | n/a |"));
  assert.ok(!report.includes("### Reverts"));
});

test("lists reverts and long-running reviews in the report", () => {
  const report = formatReport(
    summarise([
      pr(7, { title: 'Revert "feat: x"' }),
      pr(8, { title: "fix: y", rounds: 6 }),
    ]),
    { since: new Date(), until: new Date() },
  );

  assert.ok(report.includes('### Reverts\n\n- #7 Revert "feat: x"'));
  assert.ok(
    report.includes("### Over 3 review rounds\n\n- #8 fix: y (6 rounds)"),
  );
});

const api = "https://api.github.com";
const custom = "https://example.invalid/api/v3";
const until = new Date("2026-10-26T08:00:00.500Z");
const since = new Date("2026-10-19T08:00:00.500Z");
const repo = "/repos/example/test";
const response = (data: unknown, next?: string) =>
  Response.json(
    data,
    next ? { headers: { link: `<${next}>; rel="next"` } } : {},
  );
const item = (number: number, when?: string) => {
  const { title, created_at, merged_at } = pr(number);
  return {
    number,
    title,
    created_at,
    pull_request: { merged_at: when ?? merged_at },
  };
};
const search = (items: unknown[], total = items.length) => ({
  incomplete_results: false,
  total_count: total,
  items,
});
const connection = (nodes: unknown[]) => ({
  totalCount: nodes.length,
  nodes: nodes.slice(0, 10),
  pageInfo: { hasNextPage: nodes.length > 10 },
});
const bot = "chatgpt-codex-connector";
const review = (oid: string, login = bot, type = "Bot") => ({
  author: { __typename: type, login },
  commit: { oid },
});
const details = (
  number: number,
  reviews: unknown[] = [],
  comments: unknown[] = [],
) => ({
  number,
  reviews: connection(reviews),
  comments: connection(comments),
});
const batch = (...rows: ReturnType<typeof details>[]) => ({
  data: {
    repository: Object.fromEntries(rows.map((row) => ["pr" + row.number, row])),
  },
});

function fixture(...results: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const reports: string[] = [];
  const waits: number[] = [];
  const run = (dryRun = true, apiUrl = api) =>
    runReport({
      token: "fixture-key",
      repository: "example/test",
      apiUrl,
      dryRun,
      until,
      output: (report: string) => reports.push(report),
      wait: (ms: number) => waits.push(ms),
      request: async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        const result = results.shift();
        if (result instanceof Error) throw result;
        return result ?? new Response(null, { status: 418 });
      },
    });
  return { run, calls, reports, waits };
}

test("52 merges produce the same complete report in four requests instead of 105", async () => {
  const entries = Array.from({ length: 52 }, (_, i) => item(52 - i));
  entries[0].title = 'Revert "new field"';
  entries[29].title = "Revert a change";
  const found = search(entries);
  const summaries = [codexSummary("clean"), codexSummary("later")];
  const graphql = entries.map(({ number }) =>
    details(
      number,
      [
        review("a"),
        review("a"),
        review("b", bot + "[bot]"),
        review("c"),
        review("human", bot, "User"),
        review("another", "other"),
        { author: null, commit: { oid: "deleted" } },
      ],
      summaries,
    ),
  );
  const rest = [
    codex("a"),
    codex("a"),
    codex("b"),
    codex("c"),
    { user: { login: bot }, commit_id: "human" },
    { user: { login: "other[bot]" }, commit_id: "another" },
    { user: null, commit_id: "deleted" },
  ];
  const legacy = fixture(
    response(found),
    ...entries.flatMap(() => [response(rest), response(summaries)]),
  );
  await legacy.run(true, custom + "/");
  assert.equal(legacy.calls.length, 105);
  assert.ok(
    legacy.calls.every(
      ({ url, init }) => url.startsWith(custom + "/") && init.method === "GET",
    ),
  );

  const pages = [
    graphql.slice(0, 25),
    graphql.slice(25, 50),
    graphql.slice(50),
  ];
  const grouped = fixture(
    response(found),
    ...pages.map((rows) => response(batch(...rows))),
  );
  await grouped.run();
  assert.equal(grouped.calls.length, 4);
  assert.deepEqual(grouped.reports, legacy.reports);
  assert.equal(
    grouped.reports[0],
    formatReport(
      summarise(
        entries.map(({ number, title }) => pr(number, { title, rounds: 4 })),
      ),
      { since, until },
    ),
  );
  assert.equal(
    grouped.calls[0].url,
    api +
      "/search/issues?per_page=100&q=" +
      encodeURIComponent(
        "repo:example/test is:pr is:merged merged:>=2026-10-19T08:00:00Z",
      ),
  );
  for (const [i, { url, init }] of grouped.calls.slice(1).entries()) {
    assert.equal(url, api + "/graphql");
    assert.equal(init.method, "POST");
    const { query, variables } = JSON.parse(String(init.body));
    assert.deepEqual(variables, { owner: "example", name: "test" });
    assert.match(query, /^query MergeHealth/);
    assert.match(query, /reviews\(first: 10\)/);
    assert.match(query, /comments\(first: 10\)/);
    assert.deepEqual(
      Array.from(
        query.matchAll(/pr(\d+): pullRequest\(number: (\d+)\)/g),
        ([, key, value]) => [key, value],
      ),
      pages[i].map(({ number }) => [String(number), String(number)]),
    );
  }
});

test("search keeps exact cutoff and only overflowing or missing-commit connections page through REST", async () => {
  const boundary = {
    ...item(3, since.toISOString()),
    created_at: "2026-10-19T07:00:00Z",
  };
  const reviews = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1,
    ...codex(i === 100 ? "last" : "first"),
  }));
  const comments = [
    ...Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: "plain" })),
    { id: 101, ...codexSummary("clean") },
  ];
  const testRun = fixture(
    response(
      search([item(1), item(4, "2026-10-19T08:00:00.499Z")], 4),
      api + "/search/issues?page=2",
    ),
    response(search([item(2), boundary], 4)),
    response(
      batch(
        details(
          1,
          reviews.map((r) => review(r.commit_id)),
          [codexSummary("last")],
        ),
        details(2, [review("a")], comments),
        details(
          3,
          [{ author: review("ignored").author, commit: null }],
          [codexSummary("rest")],
        ),
      ),
    ),
    response(reviews.slice(0, 100), api + repo + "/pulls/1/reviews?page=2"),
    response(reviews.slice(100)),
    response(comments.slice(0, 100), api + repo + "/issues/2/comments?page=2"),
    response(comments.slice(100)),
    response([{ id: 1, ...codex("rest") }]),
  );
  await testRun.run();
  assert.equal(testRun.calls.length, 8);
  assert.deepEqual(
    testRun.calls.slice(1).map((c) => new URL(c.url).pathname),
    [
      "/search/issues",
      "/graphql",
      repo + "/pulls/1/reviews",
      repo + "/pulls/1/reviews",
      repo + "/issues/2/comments",
      repo + "/issues/2/comments",
      repo + "/pulls/3/reviews",
    ],
  );
  assert.doesNotMatch(String(testRun.calls[2].init.body), /pr4:/);
  assert.deepEqual(testRun.reports, [
    formatReport(
      summarise([
        pr(1, { rounds: 2 }),
        pr(2, { rounds: 2 }),
        pr(3, { rounds: 1 }),
      ]),
      { since, until },
    ),
  ]);
});

async function fails(run: Promise<unknown>, reason: string) {
  await assert.rejects(run, (error: Error) => {
    assert.equal(error.message, reason);
    assert.equal(diagnostic(error), "merge-health failed: " + reason);
    return true;
  });
}

test("incomplete or malformed searches fail before reading any PR details", async () => {
  for (const found of [
    { ...search([item(1)]), incomplete_results: true },
    search([item(1), item(1)]),
    search([item(1)], 2),
    search([item(-1)]),
    search([{ ...item(1), number: "1 query" }]),
    search([item(1, "bad date")]),
    search([null]),
    { ...search([item(1)]), total_count: "1" },
  ]) {
    const run = fixture(response(found));
    await assert.rejects(
      run.run(false),
      /search: (invalid response|incomplete result)/,
    );
    assert.equal(run.calls.length, 1);
    assert.deepEqual(run.reports, []);
  }
  const duplicate = fixture(
    response(search([item(1)], 2), api + "/search/issues?page=2"),
    response(search([item(1)], 2)),
  );
  await fails(duplicate.run(false), "search: incomplete result");
  assert.equal(duplicate.calls.length, 2);
  const mismatch = fixture(
    response(search([item(1)], 2), api + "/search/issues?page=2"),
    response(search([item(2)], 3)),
  );
  await fails(mismatch.run(false), "search: incomplete result");
  assert.equal(mismatch.calls.length, 2);
});

test("invalid GraphQL data cannot print or publish even after a complete first batch", async () => {
  const pr = details(26, [review("a")], [codexSummary("a")]);
  const items = Array.from({ length: 26 }, (_, i) => item(i + 1));
  for (const bad of [
    null,
    {},
    { data: { repository: null } },
    batch(pr, details(77)),
    { ...batch(pr), errors: [{ message: "fixture-key secret body" }] },
    ...[
      null,
      {},
      details(27),
      { ...pr, reviews: null },
      { ...pr, comments: null },
      { ...pr, reviews: { ...pr.reviews, totalCount: 2 } },
      { ...pr, comments: { ...pr.comments, pageInfo: { hasNextPage: true } } },
      { ...pr, comments: { ...pr.comments, pageInfo: {} } },
      details(26, [null]),
      details(26, [{}]),
      details(26, [{ ...review("x"), author: {} }]),
      details(26, [review("")]),
      details(26, [], [null]),
      details(26, [], [{}]),
    ].map((pr26) => ({ data: { repository: { pr26 } } })),
  ]) {
    const run = fixture(
      response(search(items)),
      response(batch(...items.slice(0, 25).map((row) => details(row.number)))),
      response(bad),
    );
    await assert.rejects(
      run.run(false),
      /^Error: batch: (invalid response|incomplete result|GraphQL error)$/,
    );
    assert.deepEqual(run.reports, []);
    assert.equal(run.calls.length, 3);
  }
});

test("a short REST fallback and malformed REST nodes cannot produce a partial report", async () => {
  const page = () =>
    response(batch(details(1, [], Array(11).fill({ body: "x" }))));
  for (const malformed of [
    Array(10).fill({ body: "x" }),
    Array(11).fill(null),
    {},
  ]) {
    const run = fixture(
      response(search([item(1)])),
      page(),
      response(malformed),
    );
    await assert.rejects(
      run.run(false),
      /comments: (invalid response|incomplete result)/,
    );
    assert.deepEqual(run.reports, []);
    assert.equal(run.calls.length, 3);
  }
});

test("temporary reads including GraphQL POST recover in at most three attempts", async () => {
  const run = fixture(
    new TypeError("fixture-key body"),
    new Response(null, { status: 408 }),
    response(search([item(2)])),
    new Response(null, { status: 429 }),
    new Response(null, { status: 503 }),
    response(batch(details(2))),
  );
  await run.run();
  assert.equal(run.reports.length, 1);
  assert.deepEqual(run.waits, [250, 250, 250, 250]);
  assert.deepEqual(
    run.calls.map(({ init }) => init.method),
    ["GET", "GET", "GET", "POST", "POST", "POST"],
  );
  for (const { init } of run.calls) {
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, "manual");
  }
  for (const name of ["TimeoutError", "TypeError"]) {
    const error = Object.assign(new Error("fixture-key body"), { name });
    const run = fixture(error, error, error);
    await fails(
      run.run(false),
      name === "TimeoutError" ? "search: timeout" : "search: network error",
    );
    assert.equal(run.calls.length, 3);
    assert.deepEqual(run.waits, [250, 250]);
    assert.deepEqual(run.reports, []);
  }
});

test("denial and bad JSON fail once without credentials or response text", async () => {
  const denied = fixture(
    response(search([item(1)])),
    new Response("untrusted body fixture-key", {
      status: 403,
      headers: { "x-debug": "untrusted" },
    }),
  );
  await fails(denied.run(false), "batch: HTTP 403");
  assert.equal(denied.calls.length, 2);
  assert.deepEqual(denied.waits, []);
  assert.deepEqual(denied.reports, []);
  const bad = fixture(new Response("private response"));
  await fails(bad.run(), "search: invalid response");
  assert.equal(bad.calls.length, 1);
  assert.equal(
    diagnostic(new Error("fixture-key")),
    "merge-health failed: unexpected failure",
  );
});

test("pagination cannot change host, leave the enterprise API or loop", async () => {
  for (const next of [
    api + "/search/issues?page=2",
    "https://example.invalid/not-api",
    "https://secret.invalid/fixture-key",
  ]) {
    const run = fixture(response(search([item(1)], 2), next));
    await fails(run.run(false, custom), "search: invalid response");
    assert.equal(run.calls.length, 1);
  }
  const next = custom + "/search/issues?page=2";
  const loop = fixture(
    response(search([], 1), next),
    response(search([], 1), next),
  );
  await fails(loop.run(false, custom), "search: incomplete result");
  assert.equal(loop.calls.length, 2);
});

test("publication finds the existing tracking issue across pages and never retries writes", async () => {
  const empty = () => response(search([]));
  const issue = { number: 1234, title: ISSUE_TITLE };
  const url = api + repo + "/issues";
  const success = fixture(
    empty(),
    response([{ ...issue, number: 99, pull_request: {} }], url + "?page=2"),
    response([issue]),
    response({ id: 1 }),
  );
  await success.run(false);
  assert.equal(success.calls.length, 4);
  assert.equal(
    success.calls[1].url,
    url + "?state=open&creator=github-actions%5Bbot%5D&per_page=100",
  );
  assert.equal(success.calls[3].url, url + "/1234/comments");
  assert.deepEqual(JSON.parse(String(success.calls[3].init.body)), {
    body: success.reports[0],
  });
  const failed = () => new Response("secret", { status: 503 });
  const create = fixture(empty(), response([]), failed());
  await fails(create.run(false), "create: HTTP 503");
  assert.equal(create.calls.length, 3);
  assert.equal(create.calls[2].url, url);
  assert.deepEqual(create.waits, []);
  const comment = fixture(
    empty(),
    response([]),
    response(issue),
    new TypeError("private"),
  );
  await fails(comment.run(false), "comment: network error");
  assert.deepEqual(
    comment.calls.map(({ init }) => init.method),
    ["GET", "GET", "POST", "POST"],
  );
  assert.deepEqual(comment.waits, []);
  const dry = fixture(empty());
  await dry.run();
  assert.equal(dry.calls.length, 1);
  assert.deepEqual(dry.reports, success.reports);
});
