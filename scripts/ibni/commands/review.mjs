import { mkdir } from "node:fs/promises";
import path from "node:path";
import { sanitizeSegment, workspaceConfig, workspaceRoot } from "../lib/config.mjs";
import { WorkspaceError } from "../lib/errors.mjs";
import { changeRequestForge, configuredRemoteRepository } from "../lib/forge.mjs";
import { pathExists } from "../lib/fs.mjs";
import { cleanOutput, git, repositoryAt } from "../lib/git.mjs";
import { withRepositoryLock } from "../lib/lock.mjs";
import { evidenceDirectoryFor, inspectImplementationWorktrees, writeMetadata } from "../lib/metadata.mjs";

const GITHUB_PULL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/(?:files|commits|checks))?\/?(?:[?#].*)?$/i;
// Cleanup leaves alone a worktree locked with any other reason, so a review
// worktree's lock starts the way every ibni lock does.
const LOCK_REASON = "Coding agent implementation review";

// The pull request a review URL names, with the URL in one canonical form, so
// a second request for the same review finds the first one's worktree.
export function reviewTarget(url) {
  const match = typeof url === "string" ? url.match(GITHUB_PULL) : null;
  if (!match) throw new WorkspaceError("review requires --pr <github-pull-request-url>", "Only GitHub pull requests can be reviewed: the review is posted as a GitHub review.");
  const [, owner, repo, number] = match;
  const slug = `${owner}/${repo.replace(/\.git$/i, "")}`;
  return { slug, number: Number(number), prUrl: `https://github.com/${slug}/pull/${Number(number)}` };
}

// The remote of this clone that is the pull request's repository.
async function remoteFor(root, slug) {
  const remotes = cleanOutput(await git(root, ["remote"])).split("\n").filter(Boolean);
  for (const remote of remotes) {
    const parsed = await configuredRemoteRepository(root, remote);
    if (parsed && `${parsed.namespace}/${parsed.repo}`.toLowerCase() === slug.toLowerCase()) return remote;
  }
  throw new WorkspaceError(`this repository has no remote for ${slug}`, `Run ibni review from a clone of ${slug}.`);
}

async function freeLeaf(parent, number, repo) {
  const base = sanitizeSegment(`review-${repo}-${number}`, "review");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const leaf = attempt ? `${base}-${attempt + 1}` : base;
    const worktreePath = path.join(parent, leaf);
    if (!await pathExists(worktreePath) && !await pathExists(evidenceDirectoryFor(worktreePath))) return worktreePath;
  }
  throw new WorkspaceError("could not allocate a collision-free review worktree path");
}

// A review gets its own worktree at the pull request's head, detached: no
// branch is made, so there is nothing to commit to or push (decision 0029).
// An open pull request's existing review worktree is reused and moved to the
// current head when it is clean. Cleanup removes it once the pull request has
// merged or closed.
export async function reviewWorkspace({ cwd = process.cwd(), prUrl: url }) {
  const target = reviewTarget(url);
  const config = await workspaceConfig();
  const repository = await repositoryAt(cwd);
  const remote = await remoteFor(repository.root, target.slug);
  const forge = changeRequestForge({ name: null }, target.prUrl);
  let request;
  try {
    request = await forge.changeRequest(repository.root, target.prUrl);
  } catch (error) {
    throw new WorkspaceError("could not read the pull request from GitHub", error.message);
  }
  if (request.state !== "OPEN") throw new WorkspaceError(`the pull request is ${request.state.toLowerCase()}, not open`, "Only an open pull request is reviewed.");
  if (!request.headSha) throw new WorkspaceError("gh returned no head commit for the pull request", JSON.stringify(request));

  return withRepositoryLock(repository.commonDirectory, async () => {
    // The head commit, and the base branch so the diff can be read locally.
    await git(repository.root, ["fetch", "--quiet", "--no-tags", remote, `refs/pull/${target.number}/head`]);
    if (request.baseBranch) await git(repository.root, ["fetch", "--quiet", "--no-tags", remote, `refs/heads/${request.baseBranch}:refs/remotes/${remote}/${request.baseBranch}`], { allowedExitCodes: [0, 1, 128] });
    await git(repository.root, ["cat-file", "-e", `${request.headSha}^{commit}`]);
    const review = { slug: target.slug, number: target.number, headSha: request.headSha, prUrl: target.prUrl };
    const now = new Date().toISOString();

    const existing = (await inspectImplementationWorktrees(repository.commonDirectory))
      .find((entry) => entry.worktreeExists && entry.metadata?.review?.prUrl === target.prUrl);
    if (existing) {
      const status = await git(existing.worktreePath, ["status", "--porcelain=v1", "--untracked-files=all"]);
      if (status.stdout.length) throw new WorkspaceError("the pull request's review worktree has changes", `A review never changes files; look at ${existing.worktreePath} before reviewing again.`);
      await git(existing.worktreePath, ["checkout", "--quiet", "--detach", request.headSha]);
      await writeMetadata(existing.gitDirectory, { ...existing.metadata, review, updatedAt: now });
      return { operation: "review", worktreePath: existing.worktreePath, ...review, reused: true };
    }

    const parent = await workspaceRoot(repository, config);
    await mkdir(parent, { recursive: true });
    const worktreePath = await freeLeaf(parent, target.number, target.slug.split("/")[1]);
    await git(repository.root, ["worktree", "add", "--quiet", "--detach", "--lock", "--reason", `${LOCK_REASON} ${target.slug}#${target.number}`, worktreePath, request.headSha]);
    try {
      const reviewRepository = await repositoryAt(worktreePath);
      await writeMetadata(reviewRepository.gitDirectory, {
        version: 1,
        kind: "review",
        // No sessionId, branch or prUrl: no lifecycle command (verify,
        // publish, adopt, mark-pr) can ever take a review worktree.
        worktreePath: reviewRepository.root,
        controlWorktreePath: repository.root,
        commonDirectory: repository.commonDirectory,
        remote,
        review,
        createdAt: now,
        updatedAt: now,
      });
      return { operation: "review", worktreePath: reviewRepository.root, ...review, reused: false };
    } catch (error) {
      await git(repository.root, ["worktree", "unlock", worktreePath], { allowedExitCodes: [0, 128] });
      await git(repository.root, ["worktree", "remove", "--force", worktreePath], { allowedExitCodes: [0, 128] });
      throw error;
    }
  });
}
