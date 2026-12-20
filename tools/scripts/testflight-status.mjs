const name = "xcode-cloud / testflight";
const windowMs = 3 * 60 * 60 * 1000;
const shaPattern = /^[0-9a-f]{40}$/;

async function current(github, repo, sha) {
  for await (const page of github.paginate.iterator(
    github.rest.repos.listCommitStatusesForRef,
    { ...repo, ref: sha, per_page: 100 },
  )) {
    const status = page.data.find((s) => s.context === name);
    if (status) return status;
  }
}

// Only push runs of this path-filtered workflow correspond to automatic
// TestFlight builds. Their creation time is the merge, unlike the author's date.
export async function selectRevisions(
  github,
  context,
  core,
  requested,
  now = Date.now(),
) {
  const { eventName, repo } = context;
  const selected = new Map();
  if (eventName === "push") {
    selected.set(context.sha, false);
  } else {
    const manual = eventName === "workflow_dispatch";
    if (manual && !shaPattern.test(requested))
      throw new Error("Supply the full SHA of a main push");
    const query = manual
      ? { workflow_id: "ci.yml", head_sha: requested }
      : {
          workflow_id: "xcode-cloud-status.yml",
          created: ">=" + new Date(now - 24 * 60 * 60 * 1000).toISOString(),
        };
    const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
      ...repo,
      ...query,
      branch: "main",
      event: "push",
      per_page: 100,
    });
    for (const run of runs) {
      const sha = run.head_sha;
      if (
        run.head_branch !== "main" ||
        run.event !== "push" ||
        !shaPattern.test(sha) ||
        (manual && sha !== requested)
      )
        continue;
      const expired = now - Date.parse(run.created_at) >= windowMs;
      // One final read for a still-pending run on the first tick after the
      // deadline, even if GitHub delayed a scheduled run.
      if (
        !manual &&
        expired &&
        (await current(github, repo, sha))?.state !== "pending"
      )
        continue;
      selected.set(sha, !manual && expired);
    }
    if (manual && !selected.size)
      throw new Error("No main CI push for that SHA");
  }
  if (!selected.size) return [];
  // Referring to an absent environment from a job would silently create it
  // without protection rules. Let the operator set it up on main first.
  try {
    await github.rest.repos.getEnvironment({
      ...repo,
      environment_name: "release-read",
    });
  } catch (error) {
    if (error.status !== 404) throw error;
    core.warning(
      "Xcode Cloud reporting needs the release-read environment. See tools/scripts/TESTFLIGHT.md. No build result was reported.",
    );
    return [];
  }
  return [...selected].map(([sha, expired]) => ({
    sha,
    expired,
    ...(eventName === "workflow_dispatch" ? { manual: true } : {}),
  }));
}

// Runs in a separate job without the App Store Connect key. Keep the actual
// build result across temporary lookup failures and never post a duplicate.
export async function publishStatuses(github, repo, revisions, reports) {
  const allowed = new Set(revisions.map((r) => r.sha));
  for (const { sha, state, description, target_url } of reports) {
    if (
      !allowed.delete(sha) ||
      !shaPattern.test(sha) ||
      !["pending", "success", "failure", "error"].includes(state) ||
      typeof description !== "string" ||
      !description.length ||
      description.length > 140 ||
      (target_url &&
        !/^https:\/\/appstoreconnect\.apple\.com\/apps\/\d+\/ci\/builds\/[A-Za-z0-9-]+$/.test(
          target_url,
        )) ||
      (["success", "failure"].includes(state) && !target_url)
    )
      throw new Error("Unexpected TestFlight status");
    const previous = await current(github, repo, sha);
    if (
      previous?.state === state &&
      previous.description === description &&
      (previous.target_url || "") === (target_url || "")
    )
      continue;
    if (["success", "failure"].includes(previous?.state) && !target_url)
      continue;
    await github.rest.repos.createCommitStatus({
      ...repo,
      sha,
      context: name,
      state,
      description,
      target_url,
    });
  }
  if (allowed.size) throw new Error("Missing TestFlight result");
}
