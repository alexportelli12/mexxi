import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { canonicalPath } from "../lib/fs.mjs";
import { workspaceConfig } from "../lib/config.mjs";
import { changeRequestForge, detectForge } from "../lib/forge.mjs";
import { cleanOutput, fetchBranch, git, isAncestor, refExists, remoteBranchSha, repositoryAt } from "../lib/git.mjs";
import { activeRunSessions, withRepositoryLock } from "../lib/lock.mjs";
import { MEDIA_BRANCH, updateMediaBranch } from "../lib/media.mjs";
import { evidenceDirectoryFor, inspectImplementationWorktrees, workspaceSummary } from "../lib/metadata.mjs";
import { appendRunLog, runLogEntry } from "../lib/run-log.mjs";
import { unmanagedFolders } from "../lib/session.mjs";

const DAY_MS = 86_400_000;
const LOOSE_MEDIA_GRACE_DAYS = 2;
const PLAYWRIGHT_DUMP = /^(?:page-\d{4}-.+\.(?:yml|png)|console-\d{4}-.+\.log)$/;
// ibni locks every worktree it makes with this reason; any other lock was
// set by a person, and cleanup leaves that worktree alone.
const IBNI_LOCK_REASON = "Coding agent implementation";

// Scans top-level stray Playwright dump files directly inside worktreeRoot
// older than LOOSE_MEDIA_GRACE_DAYS (or pruneAfterDays when shorter).
async function sweepLooseMedia(worktreeRoot, { dryRun, graceDays, now = Date.now() }) {
  const entries = await readdir(worktreeRoot, { withFileTypes: true }).catch(() => []);
  const cutoffMs = Math.min(LOOSE_MEDIA_GRACE_DAYS, graceDays) * DAY_MS;
  const paths = [];
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !PLAYWRIGHT_DUMP.test(entry.name)) continue;
    const filePath = path.join(worktreeRoot, entry.name);
    try {
      const info = await stat(filePath);
      if (now - info.mtimeMs < cutoffMs) continue;
      paths.push(filePath);
      if (!dryRun) {
        await rm(filePath, { force: true });
        removed += 1;
      }
    } catch {
      // Ignore files that disappeared or cannot be inspected.
    }
  }
  return { count: paths.length, removed, paths: paths.sort() };
}

// Days since anything happened in the workspace: its last lifecycle change,
// step or record. NaN when the metadata holds no readable time.
function idleDays(metadata, now = Date.now()) {
  const times = [metadata.updatedAt, metadata.createdAt, ...(metadata.steps ?? []).map((step) => step.endedAt), ...(metadata.records ?? []).map((record) => record.at)]
    .map((value) => Date.parse(value)).filter(Number.isFinite);
  return times.length ? (now - Math.max(...times)) / DAY_MS : Number.NaN;
}

// Each worktree's lock reason, from git worktree list ("locked" alone has none).
async function worktreeLocks(root) {
  const result = await git(root, ["worktree", "list", "--porcelain"]);
  const locks = new Map();
  let current = null;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (current && (line === "locked" || line.startsWith("locked "))) locks.set(current, line.slice("locked".length).trim());
  }
  return locks;
}

// The pull request's state and merge commit from its forge, or a diagnostic.
async function pullRequestState(root, metadata, config) {
  try {
    const forge = changeRequestForge(await detectForge({ root, remote: metadata.remote, baseSha: metadata.baseSha, config }), metadata.prUrl);
    if (!forge.name) return { state: null, mergeCommit: null, diagnostic: forge.reason };
    const { state, mergeCommit } = await forge.changeRequest(root, metadata.prUrl);
    return { state, mergeCommit, diagnostic: null };
  } catch (error) {
    return { state: null, mergeCommit: null, diagnostic: error.message };
  }
}

async function verifyBranchConsumed(root, metadata, candidateSha) {
  if (!await refExists(root, `refs/heads/${metadata.branch}`)) {
    return { established: false, diagnostic: "the recorded branch no longer exists locally; restore it or remove the workspace manually" };
  }
  let latestDefaultSha;
  try {
    latestDefaultSha = await fetchBranch(root, metadata.fetchUrl, metadata.defaultBranch);
  } catch (error) {
    return { established: false, diagnostic: `could not fetch the remote default branch: ${error.message}` };
  }
  try {
    if (await isAncestor(root, candidateSha, latestDefaultSha)) {
      return { established: true, diagnostic: null };
    }
  } catch (error) {
    return { established: false, diagnostic: `Git rejected the consumption evidence: ${error.message}` };
  }
  return {
    established: false,
    diagnostic: "the branch history is not contained in the remote default branch",
  };
}

async function currentInvocationWorktree() {
  const invocationRoot = await canonicalPath(process.cwd());
  const repository = await repositoryAt(invocationRoot);
  return { invocationRoot, gitDirectory: repository.gitDirectory };
}

async function cleanupStatus(entry, activeGitDirectory, repositoryRoot, config, context) {
  const base = { worktreePath: entry.worktreePath };
  if (!entry.worktreeExists) {
    return { ...base, decision: "protect", reason: `worktree path is inaccessible: ${entry.error || "missing directory"}` };
  }
  if (!entry.metadata) {
    return { ...base, decision: "protect", reason: "not an owned implementation worktree" };
  }
  const metadata = entry.metadata;
  const summary = workspaceSummary(entry);
  if (entry.gitDirectory === activeGitDirectory) {
    return { ...base, summary, decision: "protect", reason: "this cleanup invocation runs from this worktree" };
  }
  if (metadata.pendingOperation) {
    return { ...base, summary, decision: "protect", reason: `incomplete ${metadata.pendingOperation.type} lifecycle operation` };
  }
  if (context.activeSessions.has(metadata.sessionId)) {
    return { ...base, summary, decision: "protect", reason: "a setup or verify run of this session is in progress" };
  }
  const lockReason = context.locks.get(entry.worktreePath);
  if (lockReason !== undefined && !lockReason.startsWith(IBNI_LOCK_REASON)) {
    return { ...base, summary, decision: "protect", reason: `the worktree was locked by hand${lockReason ? `: ${lockReason}` : ""}` };
  }
  const statusResult = await git(entry.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"], {
    allowedExitCodes: [0, 1, 128],
  });
  if (statusResult.code !== 0) {
    return { ...base, summary, decision: "protect", reason: `could not inspect worktree state: ${cleanOutput(statusResult) || statusResult.stderr.trim()}` };
  }
  if (statusResult.stdout.length > 0) {
    return { ...base, summary, decision: "protect", reason: "contains uncommitted or untracked work" };
  }
  // A review worktree (ibni review) holds no work of its own and no branch:
  // it goes once the pull request it reviewed has merged or closed.
  if (metadata.review) {
    const { state, diagnostic } = await pullRequestState(repositoryRoot, { ...metadata, prUrl: metadata.review.prUrl }, config);
    if (!state) return { ...base, summary, decision: "protect", reason: `could not determine the reviewed pull request's state: ${diagnostic}` };
    if (state === "OPEN") return { ...base, summary, decision: "protect", reason: "the pull request under review is open" };
    return { ...base, summary, decision: "remove", outcome: "review", reason: `the reviewed pull request is ${state.toLowerCase()}`, prState: state };
  }
  // A workspace nobody returns to is pruned after workflow.pruneAfterDays:
  // one that never recorded a pull request, or whose pull request closed
  // unmerged. Its branch is kept when it holds commits on no remote.
  const graceDays = config.workflow.pruneAfterDays;
  const idle = idleDays(metadata);
  const prune = (why, outcome) => {
    if (!Number.isFinite(idle)) return { ...base, summary, decision: "protect", reason: `${why}, and its age cannot be read from its metadata` };
    if (idle < graceDays) return { ...base, summary, decision: "protect", reason: `${why}; pruned once idle for ${graceDays} days (workflow.pruneAfterDays), idle ${Math.floor(idle)} so far` };
    return { ...base, summary, decision: "remove", prune: true, outcome, reason: `${why} and idle for ${Math.floor(idle)} days (workflow.pruneAfterDays is ${graceDays})` };
  };
  if (!metadata.prUrl) return prune("no recorded pull request", "abandoned");

  const { state, mergeCommit, diagnostic } = await pullRequestState(repositoryRoot, metadata, config);
  if (!state) {
    return { ...base, summary, decision: "protect", reason: `could not determine pull request state: ${diagnostic}` };
  }
  if (state === "OPEN") {
    return { ...base, summary, decision: "protect", reason: "pull request is open" };
  }

  // Only remove the worktree once Git evidence establishes that removing it
  // cannot discard the only useful representation of the implementation
  // history: the branch (for closed PRs) or its verified merge commit
  // (for merged PRs, including squash merges) must be contained in a
  // freshly fetched remote default branch.
  let branchHead;
  try {
    branchHead = cleanOutput(await git(entry.worktreePath, ["rev-parse", "HEAD"]));
  } catch (error) {
    return { ...base, summary, decision: "protect", reason: `could not resolve the worktree head: ${error.message}` };
  }
  const candidateSha = state === "MERGED" && mergeCommit ? mergeCommit : branchHead;
  const consumption = await verifyBranchConsumed(repositoryRoot, metadata, candidateSha);
  if (!consumption.established) {
    const why = `pull request ${state.toLowerCase()} but its history could not be established as consumed: ${consumption.diagnostic}`;
    // A closed pull request's branch is kept below when only it holds the
    // commits; a merged one whose merge cannot be proven stays protected.
    return state === "CLOSED" ? { ...prune(why, "closed"), prState: state } : { ...base, summary, decision: "protect", reason: why };
  }
  return { ...base, summary, decision: "remove", reason: `pull request ${state.toLowerCase()} and its history is confirmed consumed by the remote default branch`, prState: state, outcome: state === "MERGED" ? "merged" : "closed" };
}

// Best-effort: removes the media folders of removed workspaces in one additive
// commit per publication endpoint. Failures are reported, never thrown.
async function removeWorkspaceMedia(root, removedEntries) {
  const byEndpoint = new Map();
  for (const metadata of removedEntries) {
    if (!metadata?.pushUrl || !metadata.branch) continue;
    byEndpoint.set(metadata.pushUrl, [...(byEndpoint.get(metadata.pushUrl) ?? []), metadata.branch]);
  }
  const results = [];
  for (const [pushUrl, branches] of byEndpoint) {
    try {
      if (!await remoteBranchSha(root, pushUrl, MEDIA_BRANCH)) continue;
      const { changed } = await updateMediaBranch(
        root,
        pushUrl,
        `Remove PR media for ${branches.join(", ")}`,
        (env) => git(root, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...branches], { env }),
      );
      results.push({ branches, removed: changed });
    } catch (error) {
      results.push({ branches, removed: false, error: error.message });
    }
  }
  return results;
}

// True when the remote branch holds every commit of the local one, so deleting
// the local branch loses nothing.
async function branchOnRemote(root, metadata, branch) {
  try {
    const remoteSha = await remoteBranchSha(root, metadata.pushUrl, branch);
    if (!remoteSha) return false;
    const localSha = cleanOutput(await git(root, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]));
    return localSha === remoteSha || await isAncestor(root, localSha, remoteSha);
  } catch {
    return false;
  }
}

async function removeWorkspace(root, status, metadata, config) {
  // The metadata goes with the worktree, so the run log is written first. A
  // review worktree was no run, so it leaves no line.
  if (metadata && !metadata.review) {
    try {
      await appendRunLog(config.paths.worktreeRoot, runLogEntry(metadata, { event: "removed", outcome: status.outcome }));
    } catch (error) {
      status.runLogError = error.message;
    }
  }
  await git(root, ["worktree", "unlock", status.worktreePath], {
    allowedExitCodes: [0, 128],
  });
  await git(root, ["worktree", "remove", status.worktreePath]);
  status.removed = true;
  await rm(evidenceDirectoryFor(status.worktreePath), { recursive: true, force: true });
  const branch = status.summary?.branch;
  if (branch && status.prune && await branchOnRemote(root, metadata, branch)) {
    await git(root, ["branch", "-D", branch]);
    status.branchDeleted = true;
  } else if (branch) {
    // `-d` refuses branches with unmerged local commits, keeping them.
    const branchDelete = await git(root, ["branch", "-d", branch], {
      allowedExitCodes: [0, 1],
    });
    if (branchDelete.code === 0) {
      status.branchDeleted = true;
    } else {
      status.branchRetained = true;
      status.keptBranch = branch;
      status.branchDiagnostic = branchDelete.stderr.trim();
    }
  }
}

// Callers hold the repository lock. Every per-workspace failure is reported as
// a kept workspace so one unreadable entry never blocks the others.
async function cleanupUnlocked(repository, { dryRun, activeGitDirectory, config }) {
  const inspected = await inspectImplementationWorktrees(repository.commonDirectory);
  const context = { activeSessions: await activeRunSessions(config.paths.worktreeRoot), locks: await worktreeLocks(repository.root) };
  const statuses = [];
  for (const entry of inspected) {
    try {
      statuses.push(await cleanupStatus(entry, activeGitDirectory, repository.root, config, context));
    } catch (error) {
      statuses.push({
        worktreePath: entry.worktreePath,
        owned: Boolean(entry.metadata),
        decision: "protect",
        reason: `could not inspect workspace: ${error.message}`,
      });
    }
  }

  const deletable = statuses.filter((status) => status.decision === "remove");
  let media = [];
  if (!dryRun) {
    for (const status of deletable) {
      try {
        const metadata = inspected.find((entry) => entry.worktreePath === status.worktreePath)?.metadata;
        await removeWorkspace(repository.root, status, metadata, config);
      } catch (error) {
        status.removalError = error.message;
      }
    }
    const removedMetadata = inspected
      .filter((entry) => statuses.some((status) => status.removed && status.worktreePath === entry.worktreePath))
      .map((entry) => entry.metadata);
    media = await removeWorkspaceMedia(repository.root, removedMetadata);
  }
  return {
    operation: "cleanup",
    dryRun,
    removedCount: statuses.filter((status) => status.removed).length,
    results: statuses,
    media,
  };
}

export async function cleanupWorkspaces({ cwd = process.cwd(), dryRun = true }) {
  const repository = await repositoryAt(cwd);
  const config = await workspaceConfig();
  return withRepositoryLock(repository.commonDirectory, async () => {
    const { gitDirectory: activeGitDirectory } = await currentInvocationWorktree();
    const result = await cleanupUnlocked(repository, { dryRun, activeGitDirectory, config });
    const looseMedia = await sweepLooseMedia(config.paths.worktreeRoot, { dryRun, graceDays: config.workflow.pruneAfterDays });
    return { ...result, unmanaged: await unmanagedFolders(config.paths.worktreeRoot), looseMedia };
  });
}

// prepare runs this under its lock after fetching. It must never fail or block
// preparation: any error simply means every workspace was kept.
export async function sweepConsumedWorkspaces(repository, config) {
  try {
    const result = await cleanupUnlocked(repository, {
      dryRun: false,
      activeGitDirectory: repository.gitDirectory,
      config,
    });
    const owned = result.results.filter((status) => status.summary || status.owned);
    return {
      removed: owned.filter((status) => status.removed).map((status) => ({
        worktreePath: status.worktreePath,
        branch: status.summary.branch,
        reason: status.reason,
        outcome: status.outcome,
        ...(status.prune ? { pruned: true } : {}),
        branchDeleted: Boolean(status.branchDeleted),
        ...(status.branchRetained ? { keptBranch: status.keptBranch, branchRetainedReason: status.branchDiagnostic || "branch has unmerged local commits" } : {}),
      })),
      kept: owned.filter((status) => !status.removed).map((status) => ({
        worktreePath: status.worktreePath,
        reason: status.removalError ? `removal failed: ${status.removalError}` : status.reason,
      })),
      media: result.media,
    };
  } catch (error) {
    return { removed: [], kept: [], media: [], error: error.message };
  }
}
