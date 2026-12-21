import { appendFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Builds the weekly merge health report for merge-health.yml: PRs merged in
// the last week, reverts, time from open to merge and how many
// rounds of bot review each PR needed. Posts it as a comment on one tracking
// issue, or prints it with --dry-run.

export const REVIEW_BOTS = ["chatgpt-codex-connector[bot]"];
export const ROUND_LIMIT = 3;
export const ISSUE_TITLE = "Weekly merge health";
const DAY_MS = 24 * 60 * 60 * 1000;

export function isRevert(title) {
  return /^revert\b/i.test(title.trim());
}

export function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function hoursOpen(pr) {
  return (Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / 3_600_000;
}

// The commit a clean Codex run reviewed lives only in its summary comment,
// because Codex posts a review only when it has findings. That comment is
// edited in place, so only the latest clean run is visible.
export function codexReviewedCommit(comments) {
  for (const comment of comments) {
    const match = comment.body?.match(/codex-review-state:v1 (\{.*?\}) -->/);
    if (!match) continue;
    try {
      const review = JSON.parse(match[1]).code_review;
      return review?.status === "completed"
        ? (review.commit_sha ?? null)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

// A round is one commit that Codex reviewed, so Codex looking at the same
// commit twice is still one round. Earlier clean Codex runs leave no trace,
// so this is a lower bound.
export function reviewRounds(reviews, comments) {
  const commits = new Set(
    reviews
      .filter((review) => REVIEW_BOTS.includes(review.user?.login))
      .map((review) => review.commit_id),
  );
  const codexCommit = codexReviewedCommit(comments);
  if (codexCommit) commits.add(codexCommit);
  return commits.size;
}

export function summarise(prs) {
  const rounds = prs.map((pr) => pr.rounds);
  return {
    merged: prs.length,
    reverts: prs.filter((pr) => isRevert(pr.title)),
    medianHours: median(prs.map(hoursOpen)),
    medianRounds: median(rounds),
    totalRounds: rounds.reduce((sum, value) => sum + value, 0),
    overLimit: prs
      .filter((pr) => pr.rounds > ROUND_LIMIT)
      .sort((a, b) => b.rounds - a.rounds || a.number - b.number),
  };
}

const fixed = (value) => (value === null ? "n/a" : value.toFixed(1));
const prLine = (pr, extra = "") =>
  `- #${pr.number} ${pr.title.replace(/\s+/g, " ").trim()}${extra}`;

export function formatReport(summary, { since, until }) {
  const day = (date) => date.toISOString().slice(0, 10);
  const lines = [
    `## Merge health, ${day(since)} to ${day(until)}`,
    "",
    "| Measure | Value |",
    "| --- | --- |",
    `| PRs merged | ${summary.merged} |`,
    `| Reverts | ${summary.reverts.length} |`,
    `| Median hours open to merge | ${fixed(summary.medianHours)} |`,
    `| Median review rounds per PR | ${fixed(summary.medianRounds)} |`,
    `| Review rounds in total | ${summary.totalRounds} |`,
    `| PRs over ${ROUND_LIMIT} rounds | ${summary.overLimit.length} |`,
  ];
  if (summary.reverts.length) {
    lines.push(
      "",
      "### Reverts",
      "",
      ...summary.reverts.map((pr) => prLine(pr)),
    );
  }
  if (summary.overLimit.length) {
    lines.push(
      "",
      `### Over ${ROUND_LIMIT} review rounds`,
      "",
      ...summary.overLimit.map((pr) => prLine(pr, ` (${pr.rounds} rounds)`)),
    );
  }
  lines.push(
    "",
    "<sub>A review round is a commit that Codex reviewed. Codex keeps only its latest clean run, so round counts are a lower bound. Hours run from when the PR was opened, drafts included.</sub>",
  );
  return lines.join("\n");
}

const GITHUB = "https://api.github.com";
const GROUP_SIZE = 25;
const PAGE_SIZE = 10;

class ReportError extends Error {
  constructor(operation, category) {
    super(`${operation}: ${category}`);
  }
}

function check(condition, operation, category = "invalid response") {
  if (!condition) throw new ReportError(operation, category);
}

function validNumber(number) {
  return Number.isInteger(number) && number > 0 && number <= 2147483647;
}

function validText(value) {
  return typeof value === "string" && value.length > 0;
}

function validDate(value) {
  return validText(value) && Number.isFinite(Date.parse(value));
}

function nextLink(response, current, base, operation) {
  const link = response.headers.get("link");
  if (!link) return null;
  const match = link.match(/<([^>]+)>;\s*rel="next"/);
  if (!match) {
    check(!/rel\s*=\s*"?next/i.test(link), operation);
    return null;
  }
  let next;
  try {
    next = new URL(match[1], current);
  } catch {
    throw new ReportError(operation, "invalid response");
  }
  // Never send credentials outside the configured API, even on a later page.
  check(next.href.startsWith(base + "/") && !next.hash, operation);
  return next.href;
}

function batchQuery(repository, items) {
  const [owner, name] = repository.split("/");
  const aliases = items.map(
    ({ number }) =>
      `pr${number}: pullRequest(number: ${number}) { ...ReviewData }`,
  );
  return {
    query: `query MergeHealth($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) { ${aliases.join("\n")} }
    }
    fragment ReviewData on PullRequest {
      number
      reviews(first: ${PAGE_SIZE}) {
        totalCount pageInfo { hasNextPage }
        nodes { author { __typename login } commit { oid } }
      }
      comments(first: ${PAGE_SIZE}) {
        totalCount pageInfo { hasNextPage }
        nodes { body }
      }
    }`,
    variables: { owner, name },
  };
}

function connection(value, convert) {
  const { totalCount, nodes, pageInfo } = value ?? {};
  check(
    Number.isSafeInteger(totalCount) && totalCount >= 0 && Array.isArray(nodes),
    "batch",
  );
  const overflow = totalCount > PAGE_SIZE;
  check(
    nodes.length === Math.min(totalCount, PAGE_SIZE) &&
      pageInfo?.hasNextPage === overflow,
    "batch",
    "incomplete result",
  );
  const mapped = nodes.map(convert);
  return {
    totalCount,
    rows: overflow || mapped.includes(null) ? null : mapped,
  };
}

function graphReview(node) {
  const { author, commit } = node ?? {};
  check(
    author === null ||
      (validText(author?.__typename) && validText(author.login)),
    "batch",
  );
  // GraphQL can lose the commit object after a force push. REST still
  // carries the original commit_id, so fetch this PR's reviews there.
  if (commit === null) return null;
  check(validText(commit?.oid), "batch");
  let login = author?.login;
  if (author?.__typename === "Bot" && !login.endsWith("[bot]"))
    login += "[bot]";
  return { user: author && { login }, commit_id: commit.oid };
}

function graphRows(result, items) {
  check(
    result?.errors === undefined ||
      (Array.isArray(result.errors) && !result.errors.length),
    "batch",
    "GraphQL error",
  );
  const repo = result?.data?.repository;
  check(
    repo && Object.keys(repo).length === items.length,
    "batch",
    "incomplete result",
  );
  return items.map(({ number }) => {
    const pr = repo?.[`pr${number}`];
    check(pr?.number === number, "batch", "incomplete result");
    return {
      reviews: connection(pr.reviews, graphReview),
      comments: connection(pr.comments, (comment) => {
        check(typeof comment?.body === "string", "batch");
        return comment;
      }),
    };
  });
}

function client({
  token,
  repository,
  apiUrl = GITHUB,
  request = fetch,
  wait = pause,
}) {
  let endpoint;
  try {
    endpoint = new URL(apiUrl);
  } catch {
    throw new ReportError("configuration", "invalid endpoint");
  }
  check(
    ["https:", "http:"].includes(endpoint.protocol) &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash,
    "configuration",
    "invalid endpoint",
  );
  const base = endpoint.href.replace(/\/+$/, "");
  const repo = `/repos/${repository}`;

  async function call(operation, url, body) {
    // The GraphQL POST is a read. Creating issues and posting comments
    // cannot be repeated safely, even when no response came back.
    const write = operation === "create" || operation === "comment";
    for (let attempt = 1; ; attempt++) {
      const signal = AbortSignal.timeout(15000);
      let failure;
      try {
        const response = await request(url, {
          method: body ? "POST" : "GET",
          signal,
          redirect: "manual",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "x-github-api-version": "2022-11-28",
            ...(body && { "content-type": "application/json" }),
          },
          body: body && JSON.stringify(body),
        });
        const { status } = response;
        check(
          Number.isInteger(status) && status >= 100 && status <= 599,
          operation,
        );
        if (write ? response.ok : status === 200) {
          check(
            write || !response.headers.has("content-range"),
            operation,
            "incomplete result",
          );
          return { response, data: await response.json() };
        }
        failure = new ReportError(operation, `HTTP ${status}`);
        if (![408, 429, 500, 502, 503, 504].includes(status)) throw failure;
      } catch (error) {
        if (error instanceof ReportError) throw error;
        if (error instanceof SyntaxError)
          throw new ReportError(operation, "invalid response");
        const timeout =
          signal.aborted ||
          error?.name === "TimeoutError" ||
          error?.name === "AbortError";
        failure = new ReportError(
          operation,
          timeout ? "timeout" : "network error",
        );
      }
      if (write || attempt === 3) throw failure;
      await wait(250);
    }
  }

  async function all(operation, path, pick = (data) => data) {
    const items = [];
    const seen = new Set();
    for (let url = base + path; url;) {
      check(!seen.has(url), operation, "incomplete result");
      seen.add(url);
      const { response, data } = await call(operation, url);
      const page = pick(data);
      check(Array.isArray(page), operation);
      items.push(...page);
      url = nextLink(response, url, base, operation);
    }
    // A shifted page boundary can repeat a row without changing the
    // count. Different reviews of one commit are still distinct rows.
    const numbered = operation === "search" || operation === "issues";
    if (numbered) {
      const numbers = new Set();
      for (const item of items) {
        check(validNumber(item?.number), operation);
        check(!numbers.has(item.number), operation, "incomplete result");
        numbers.add(item.number);
      }
    }
    // Custom projections may omit IDs entirely. GitHub REST fallback
    // reviews and comments must always carry them.
    if (
      (!numbered && base === GITHUB) ||
      items.some((row) => row?.id !== undefined)
    ) {
      const ids = new Set();
      for (const row of items) {
        check(Number.isSafeInteger(row?.id) && row.id > 0, operation);
        check(!ids.has(row.id), operation, "incomplete result");
        ids.add(row.id);
      }
    }
    return items;
  }

  async function mergedSince(since) {
    let total;
    const items = await all(
      "search",
      `/search/issues?per_page=100&q=${encodeURIComponent(
        `repo:${repository} is:pr is:merged merged:>=${since.toISOString().replace(/\.\d+Z$/, "Z")}`,
      )}`,
      (page) => {
        check(
          page?.incomplete_results === false,
          "search",
          "incomplete result",
        );
        check(
          Number.isSafeInteger(page.total_count) && page.total_count >= 0,
          "search",
        );
        total ??= page.total_count;
        check(total === page.total_count, "search", "incomplete result");
        return page.items;
      },
    );
    check(items.length === total, "search", "incomplete result");
    for (const item of items) {
      check(
        validText(item.title) &&
          validDate(item.created_at) &&
          validDate(item.pull_request?.merged_at),
        "search",
      );
    }
    return items.filter(
      (item) => Date.parse(item.pull_request.merged_at) >= since.getTime(),
    );
  }

  async function rows(number, type, connection) {
    if (connection?.rows) return connection.rows;
    const path = type === "reviews" ? "pulls" : "issues";
    const entries = await all(
      type,
      `${repo}/${path}/${number}/${type}?per_page=100`,
    );
    if (connection)
      check(
        entries.length === connection.totalCount,
        type,
        "incomplete result",
      );
    for (const entry of entries) {
      if (type === "reviews") {
        check(
          (entry?.user === null || validText(entry?.user?.login)) &&
            (entry.commit_id === null || validText(entry.commit_id)),
          type,
        );
      } else check(typeof entry?.body === "string", type);
    }
    return entries;
  }

  return {
    mergedSince,
    async rounds(items) {
      let batch;
      if (base === GITHUB) {
        const { data } = await call(
          "batch",
          base + "/graphql",
          batchQuery(repository, items),
        );
        batch = graphRows(data, items);
      }
      const counts = [];
      for (const [index, { number }] of items.entries()) {
        const [reviews, comments] = await Promise.all([
          rows(number, "reviews", batch?.[index].reviews),
          rows(number, "comments", batch?.[index].comments),
        ]);
        counts.push(reviewRounds(reviews, comments));
      }
      return counts;
    },
    openIssuesByActions: () =>
      all(
        "issues",
        `${repo}/issues?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`,
      ),
    createIssue: (body) => call("create", base + repo + "/issues", body),
    comment: (number, body) =>
      call("comment", `${base}${repo}/issues/${number}/comments`, { body }),
  };
}

async function trackingIssue(github) {
  const issues = await github.openIssuesByActions();
  check(
    issues.every(
      ({ title, pull_request }) =>
        validText(title) &&
        title.trim() &&
        (pull_request === undefined ||
          (pull_request !== null &&
            typeof pull_request === "object" &&
            !Array.isArray(pull_request))),
    ),
    "issues",
  );
  const existing = issues.find(
    (issue) => !issue.pull_request && issue.title === ISSUE_TITLE,
  );
  if (existing) return existing.number;
  const { data } = await github.createIssue({
    title: ISSUE_TITLE,
    body: "The merge health workflow (`.github/workflows/merge-health.yml`) comments here every Monday with the previous week's numbers. Keep this issue open so the reports stay in one place.",
  });
  check(validNumber(data?.number), "create");
  return data.number;
}

export async function runReport({
  until = new Date(),
  dryRun,
  output,
  ...options
}) {
  check(
    options.token && /^[\w.-]+\/[\w.-]+$/.test(options.repository),
    "configuration",
  );
  const github = client(options);
  const since = new Date(until.getTime() - 7 * DAY_MS);
  const prs = [];
  const merged = await github.mergedSince(since);
  for (let start = 0; start < merged.length; start += GROUP_SIZE) {
    const items = merged.slice(start, start + GROUP_SIZE);
    const counts = await github.rounds(items);
    for (const [index, item] of items.entries()) {
      prs.push({
        number: item.number,
        title: item.title,
        created_at: item.created_at,
        merged_at: item.pull_request.merged_at,
        rounds: counts[index],
      });
    }
  }
  const report = formatReport(summarise(prs), { since, until });
  if (dryRun) {
    output(report);
    return;
  }
  const issue = await trackingIssue(github);
  output(report);
  await github.comment(issue, report);
  return issue;
}

export function diagnostic(error) {
  return (
    "merge-health failed: " +
    (error instanceof ReportError ? error.message : "unexpected failure")
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const {
    GITHUB_TOKEN,
    GITHUB_REPOSITORY,
    GITHUB_STEP_SUMMARY,
    GITHUB_API_URL,
  } = process.env;
  runReport({
    token: GITHUB_TOKEN,
    repository: GITHUB_REPOSITORY,
    apiUrl: GITHUB_API_URL,
    dryRun: process.argv.includes("--dry-run"),
    output(report) {
      console.log(report);
      if (GITHUB_STEP_SUMMARY)
        appendFileSync(GITHUB_STEP_SUMMARY, `${report}\n`);
    },
  })
    .then((issue) => {
      if (issue) console.error(`Posted to issue #${issue}`);
    })
    .catch((error) => {
      console.error(diagnostic(error));
      process.exitCode = 1;
    });
}
