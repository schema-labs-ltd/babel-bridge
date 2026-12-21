import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnostic, runReport } from "./merge-health.mjs";

const firstRowId = 4_000_000_000;
const until = new Date("2026-10-26T08:00:00.500Z");
const pr = {
  number: 1,
  title: "Synthetic pull request",
  created_at: "2026-10-24T05:00:00Z",
  pull_request: { merged_at: "2026-10-24T06:00:00Z" },
};
const author = { __typename: "Bot", login: "chatgpt-codex-connector" };
function overflowing(node: unknown) {
  return {
    totalCount: 101,
    nodes: Array(10).fill(node),
    pageInfo: { hasNextPage: true },
  };
}
const batch = {
  data: {
    repository: {
      pr1: {
        number: 1,
        reviews: overflowing({ author, commit: { oid: "same" } }),
        comments: overflowing({ body: "ordinary" }),
      },
    },
  },
};

// Each fixture has a valid route to both writes, so an incomplete read
// cannot pass a negative test just because the next response is absent.
function fixture(
  intercept: (
    operation: string,
    page: number,
    body: unknown,
  ) => Response | undefined,
  custom = false,
) {
  const reads: string[] = [];
  const writes: string[] = [];
  const reports: string[] = [];
  const waits: number[] = [];
  const run = () =>
    runReport({
      token: "fixture-only",
      repository: "example/test",
      apiUrl: custom ? "https://example.invalid/api/v3" : undefined,
      until,
      dryRun: false,
      output: (text: string) => reports.push(text),
      wait: (ms: number) => waits.push(ms),
      request: async (url: string, init: RequestInit) => {
        const link = new URL(url);
        const page = Number(link.searchParams.get("page") ?? 1);
        const operation = link.pathname.endsWith("/search/issues")
          ? "search"
          : link.pathname.endsWith("/graphql")
            ? "batch"
            : link.pathname.split("/").at(-1)!;
        if (init.method === "POST" && operation !== "batch") {
          writes.push(operation);
          return Response.json({ number: 1234 }, { status: 201 });
        }
        reads.push(operation);
        const bodies: Record<string, unknown> = {
          search: { incomplete_results: false, total_count: 1, items: [pr] },
          batch,
          issues: [{ number: page, title: "An unrelated issue" }],
          reviews: [],
          comments: [],
        };
        if (operation === "reviews" || operation === "comments") {
          bodies[operation] = Array.from(
            { length: page === 1 ? 100 : 1 },
            (_, i) => ({
              id: firstRowId + (page - 1) * 100 + i,
              ...(operation === "reviews"
                ? { user: { login: author.login + "[bot]" }, commit_id: "same" }
                : { body: "ordinary" }),
            }),
          );
        }
        const body = bodies[operation];
        const override = intercept(operation, page, body);
        if (override) return override;
        link.searchParams.set("page", "2");
        const next =
          page === 1 && ["issues", "reviews", "comments"].includes(operation);
        return Response.json(
          body,
          next ? { headers: { link: "<" + link.href + '>; rel="next"' } } : {},
        );
      },
    });
  async function rejects(reason: string) {
    await assert.rejects(run(), (error: Error) => {
      assert.equal(diagnostic(error), "merge-health failed: " + reason);
      return true;
    });
    assert.deepEqual(reports, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(waits, []);
  }
  return { run, reads, writes, waits, reports, rejects };
}

test("distinct REST IDs for the same commit count once and both writes accept 201", async () => {
  const ok = fixture(() => undefined);
  await ok.run();
  assert.deepEqual(ok.writes, ["issues", "comments"]);
  assert.match(ok.reports[0], /Review rounds in total \| 1 \|/);
});

test("incomplete HTTP successes block all output and writes", async () => {
  for (const target of ["search", "batch", "reviews", "comments", "issues"]) {
    for (const status of [202, 206]) {
      const run = fixture(
        (operation, page, body) => {
          if (target !== operation || page !== 1) return;
          return Response.json(body, {
            status,
            headers: status === 206 ? { "content-range": "items 0-0/2" } : {},
          });
        },
        target === "reviews" || target === "comments",
      );
      await run.rejects(target + ": HTTP " + status);
      assert.equal(run.reads.filter((op) => op === target).length, 1);
    }
  }
});

test("a range response cannot masquerade as a successful complete issues list", async () => {
  const run = fixture((op, _, body) => {
    if (op === "issues")
      return Response.json(body, {
        headers: { "content-range": "items 0-0/2" },
      });
  });
  await run.rejects("issues: incomplete result");
});

test("only transient server statuses retry", async () => {
  for (const status of [500, 502, 503, 504]) {
    const run = fixture(() => new Response(null, { status }));
    await assert.rejects(run.run(), new RegExp("search: HTTP " + status));
    assert.deepEqual(run.reads, ["search", "search", "search"]);
    assert.deepEqual(run.waits, [250, 250]);
    assert.deepEqual(run.writes, []);
    assert.deepEqual(run.reports, []);
  }
  const permanent = fixture(() => new Response(null, { status: 501 }));
  await permanent.rejects("search: HTTP 501");
  assert.deepEqual(permanent.reads, ["search"]);
});

test("REST pagination rejects an overlapping row even if totalCount still matches", async () => {
  for (const target of ["reviews", "comments"]) {
    const run = fixture((operation, page, body) => {
      if (operation === target && page === 2 && Array.isArray(body))
        return Response.json([{ ...body[0], id: firstRowId + 99 }]);
    });
    await run.rejects(target + ": incomplete result");
  }
});

test("REST row IDs must be complete and valid across pages", async () => {
  for (const custom of [false, true]) {
    for (const id of [undefined, null, -1, 1.5, "101"]) {
      const run = fixture((operation, page, body) => {
        if (operation === "reviews" && page === 2 && Array.isArray(body))
          return Response.json([{ ...body[0], id }]);
      }, custom);
      await run.rejects("reviews: invalid response");
    }
  }
  const missing = fixture((operation) => {
    if (operation === "comments")
      return Response.json(Array(101).fill({ body: "ordinary" }));
  });
  await missing.rejects("comments: invalid response");
});

test("invalid tracking pages cannot create a new issue or select an invalid target", async () => {
  for (const issue of [
    null,
    { number: 2, title: "  " },
    { number: 2, title: "Weekly merge health", pull_request: true },
    { number: 2, title: "Weekly merge health", pull_request: [] },
    { number: 1, title: "Weekly merge health" },
  ]) {
    const run = fixture((operation, page) => {
      if (operation === "issues" && page === 2) return Response.json([issue]);
    });
    await run.rejects(
      issue?.number === 1
        ? "issues: incomplete result"
        : "issues: invalid response",
    );
  }
});
