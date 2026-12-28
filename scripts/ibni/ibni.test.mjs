import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.mjs";
import { COMMANDS } from "./ibni.mjs";
import { MEDIA_EXTENSIONS } from "./lib/media.mjs";
import { parseLsofListeners, parseSsListeners } from "./lib/ports.mjs";
import { summarizeTimings } from "./lib/timings.mjs";
import { layoutMap } from "./lib/tour-map.mjs";
import { scopedSpawn } from "./lib/scope.mjs";

const cli = fileURLToPath(new URL("./ibni.mjs", import.meta.url));
const VERIFY_SCRIPT = "node -e \"process.exit(require('fs').existsSync('FAIL') ? 1 : 0)\"";

function run(command, args, { cwd, env, allowedExitCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      const result = { code, stdout, stderr };
      if (!allowedExitCodes.includes(code)) {
        reject(new Error(`${command} ${args.join(" ")} failed (${code})\n${stderr || stdout}`));
      } else {
        resolve(result);
      }
    });
  });
}

async function git(cwd, ...args) {
  return run("git", args, { cwd });
}

async function commit(cwd, filename, content, message) {
  await writeFile(path.join(cwd, filename), content);
  await git(cwd, "add", filename);
  await git(cwd, "commit", "--quiet", "-m", message);
  return (await git(cwd, "rev-parse", "HEAD")).stdout.trim();
}

async function createFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "implementation-workspace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const control = path.join(root, "control");
  const worktrees = path.join(root, "worktrees");

  await run("git", ["init", "--quiet", "--bare", remote]);
  await run("git", ["--git-dir", remote, "symbolic-ref", "HEAD", "refs/heads/trunk"]);
  await run("git", ["init", "--quiet", "--initial-branch=trunk", seed]);
  await git(seed, "config", "user.name", "Workspace Test");
  await git(seed, "config", "user.email", "workspace@example.test");
  // The default verify command is npm run verify; this one passes unless the
  // tree holds a file named FAIL, so a test makes it fail with one commit.
  await writeFile(path.join(seed, "package.json"), `${JSON.stringify({ private: true, scripts: { verify: VERIFY_SCRIPT } })}\n`);
  await git(seed, "add", "package.json");
  await commit(seed, "README.md", "initial\n", "initial");
  await git(seed, "remote", "add", "origin", remote);
  await git(seed, "push", "--quiet", "--set-upstream", "origin", "trunk");
  await run("git", ["clone", "--quiet", remote, control]);
  await git(control, "config", "user.name", "Workspace Test");
  await git(control, "config", "user.email", "workspace@example.test");
  // prepare sweeps merged workspaces through gh; tests must never reach the
  // real CLI, so every fixture gets an unconfigured (always failing) stub.
  const gh = await ghStub(t);
  const config = path.join(root, "mexxi-config.json");
  await writeFile(config, JSON.stringify({ paths: { worktreeRoot: worktrees } }));
  const fixture = { root, remote, seed, control, worktrees, gh, config };
  // Forge calls (pull requests, CI state, issues, media URLs) need a remote on
  // a known forge; useLocalRemote takes it away again.
  await useGithubRemote(fixture);
  return fixture;
}

async function pathExists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function lifecycle(fixture, cwd, operation, options = {}, allowedExitCodes = [0], extraEnv = {}) {
  const args = [cli, operation];
  for (const [key, value] of Object.entries(options)) args.push(`--${key}`, value);
  const result = await run(process.execPath, args, {
    cwd,
    env: {
      MEXXI_CONFIG: fixture.config,
      IMPLEMENTATION_WORKTREE_ROOT: "",
      OPENCODE_WORKTREE_ROOT: "",
      ...ghEnv(fixture.gh),
      ...extraEnv,
    },
    allowedExitCodes,
  });
  return {
    ...result,
    json: result.code === 0 ? JSON.parse(result.stdout) : null,
  };
}

async function verify(fixture, prepared, allowedExitCodes = [0]) {
  const result = await lifecycle(fixture, prepared.json.worktreePath, "verify", { session: prepared.json.sessionId }, allowedExitCodes);
  return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null };
}

async function recordEvidence(fixture, prepared) {
  return verify(fixture, prepared);
}

async function advanceRemote(fixture, filename = "upstream.txt") {
  const sha = await commit(fixture.seed, filename, `${Date.now()}\n`, `update ${filename}`);
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  return sha;
}

test("prepares independent worktrees from an up-to-date custom default branch", async (t) => {
  const fixture = await createFixture(t);
  const [first, second] = await Promise.all([
    lifecycle(fixture, fixture.control, "prepare", { slug: "first change" }),
    lifecycle(fixture, fixture.control, "prepare", { slug: "second change" }),
  ]);

  assert.notEqual(first.json.sessionId, second.json.sessionId);
  assert.notEqual(first.json.branch, second.json.branch);
  assert.notEqual(first.json.worktreePath, second.json.worktreePath);
  assert.equal(first.json.defaultBranch, "trunk");
  assert.equal((await git(fixture.control, "branch", "--show-current")).stdout.trim(), "trunk");
  assert.equal((await git(first.json.worktreePath, "branch", "--show-current")).stdout.trim(), first.json.branch);
  assert.equal((await git(second.json.worktreePath, "branch", "--show-current")).stdout.trim(), second.json.branch);
});

test("uses readable slug names and numeric suffixes for repeated requests", async (t) => {
  const fixture = await createFixture(t);
  const first = await lifecycle(fixture, fixture.control, "prepare", { slug: "same change" });
  const second = await lifecycle(fixture, fixture.control, "prepare", { slug: "same change" });

  assert.equal(path.basename(first.json.worktreePath), "same-change");
  assert.equal(first.json.branch, "agent/same-change");
  assert.equal(path.basename(second.json.worktreePath), "same-change-2");
  assert.equal(second.json.branch, "agent/same-change-2");
  assert.notEqual(first.json.sessionId, second.json.sessionId);
});

test("keeps workspaces retained under a legacy root available while new ones use the configured root", async (t) => {
  const fixture = await createFixture(t);
  const identity = createHash("sha256").update(path.join(fixture.control, ".git")).digest("hex").slice(0, 10);
  const legacyRoot = path.join(fixture.root, "data", "opencode", "implementation-worktrees");
  const legacyConfig = path.join(fixture.root, "legacy-config.json");
  await writeFile(legacyConfig, JSON.stringify({ paths: { worktreeRoot: legacyRoot } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "retained", prefix: "opencode" }, [0], { MEXXI_CONFIG: legacyConfig });
  assert.equal(prepared.json.worktreePath, path.join(legacyRoot, `control-${identity}`, "retained"));
  assert.equal(prepared.json.branch, "opencode/retained");
  const gitDirectory = (await git(prepared.json.worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
  await rename(path.join(gitDirectory, "implementation-workspace.json"), path.join(gitDirectory, "opencode-implementation.json"));

  // The fixture's config names a different root: the retained session is still found.
  const info = await lifecycle(fixture, fixture.control, "info", { session: prepared.json.sessionId });
  assert.equal(info.json.worktreePath, prepared.json.worktreePath);
  const listed = await lifecycle(fixture, fixture.control, "list");
  assert.deepEqual(listed.json.workspaces.map((workspace) => workspace.worktreePath), [prepared.json.worktreePath]);
  await lifecycle(fixture, fixture.control, "verify", { session: prepared.json.sessionId });
  assert.equal(await pathExists(path.join(gitDirectory, "implementation-workspace.json")), false);
  const next = await lifecycle(fixture, fixture.control, "prepare", { slug: "next" });
  assert.equal(next.json.worktreePath, path.join(fixture.worktrees, `control-${identity}`, "next"));
});

test("takes the branch prefix from config.json unless --prefix overrides it", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { branchPrefix: "team/bots/" } }));
  const configured = await lifecycle(fixture, fixture.control, "prepare", { slug: "configured" });
  assert.equal(configured.json.branch, "team/bots/configured");
  const explicit = await lifecycle(fixture, fixture.control, "prepare", { slug: "explicit", prefix: "fix" });
  assert.equal(explicit.json.branch, "fix/explicit");
  // An agent that passes --prefix with nothing after it gets the configured prefix, not a branch without one.
  const empty = await lifecycle(fixture, fixture.control, "prepare", { slug: "empty", prefix: "" });
  assert.equal(empty.json.branch, "team/bots/empty");
});

test("refuses retired worktree-root variables and invalid configuration before touching Git", async (t) => {
  const fixture = await createFixture(t);
  for (const name of ["IMPLEMENTATION_WORKTREE_ROOT", "OPENCODE_WORKTREE_ROOT"]) {
    const result = await lifecycle(fixture, fixture.control, "prepare", { slug: "retired" }, [2], { [name]: fixture.worktrees });
    assert.match(result.stderr, new RegExp(`${name} is retired[\\s\\S]*paths\\.worktreeRoot`));
  }
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: "relative/path" } }));
  const invalid = await lifecycle(fixture, fixture.control, "prepare", { slug: "invalid" }, [2]);
  assert.match(invalid.stderr, /mexxi configuration is invalid[\s\S]*paths\.worktreeRoot/);
  assert.equal(await pathExists(fixture.worktrees), false);
  assert.equal((await git(fixture.control, "worktree", "list", "--porcelain")).stdout.match(/^worktree /gm).length, 1);
});

test("fast-forwards a clean behind control branch before creating the worktree", async (t) => {
  const fixture = await createFixture(t);
  const latest = await advanceRemote(fixture);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "behind base" });

  assert.equal((await git(fixture.control, "rev-parse", "HEAD")).stdout.trim(), latest);
  assert.equal(prepared.json.baseSha, latest);
  assert.equal((await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), latest);
});

test("refuses diverged default-branch history without changing it", async (t) => {
  const fixture = await createFixture(t);
  await commit(fixture.control, "local.txt", "local\n", "local default work");
  const localSha = (await git(fixture.control, "rev-parse", "HEAD")).stdout.trim();
  await advanceRemote(fixture);

  const result = await lifecycle(
    fixture,
    fixture.control,
    "prepare",
    { slug: "unsafe base" },
    [2],
  );
  assert.match(result.stderr, /default branch is diverged/);
  assert.equal((await git(fixture.control, "rev-parse", "HEAD")).stdout.trim(), localSha);
});

test("refuses and preserves dirty control state", async (t) => {
  const fixture = await createFixture(t);
  const dirtyPath = path.join(fixture.control, "notes.txt");
  await writeFile(dirtyPath, "user work\n");

  const result = await lifecycle(
    fixture,
    fixture.control,
    "prepare",
    { slug: "dirty control" },
    [2],
  );
  assert.match(result.stderr, /control worktree contains uncommitted or untracked work/);
  assert.equal(await readFile(dirtyPath, "utf8"), "user work\n");
});

test("rebases session-owned unpublished commits when the default branch advances", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "rebase feature" });
  const oldFeatureSha = await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  const latest = await advanceRemote(fixture);

  const synchronized = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
  );
  const newFeatureSha = (await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim();
  assert.equal(synchronized.json.strategy, "rebase");
  assert.equal(synchronized.json.requiresRevalidation, true);
  assert.notEqual(newFeatureSha, oldFeatureSha);
  await git(prepared.json.worktreePath, "merge-base", "--is-ancestor", latest, newFeatureSha);
  assert.equal(await readFile(path.join(prepared.json.worktreePath, "feature.txt"), "utf8"), "feature\n");
});

test("refuses synchronization from the wrong session and preserves both worktrees", async (t) => {
  const fixture = await createFixture(t);
  const first = await lifecycle(fixture, fixture.control, "prepare", { slug: "owner one" });
  const second = await lifecycle(fixture, fixture.control, "prepare", { slug: "owner two" });
  const secondHead = (await git(second.json.worktreePath, "rev-parse", "HEAD")).stdout.trim();

  const result = await lifecycle(
    fixture,
    second.json.worktreePath,
    "sync",
    { session: first.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /session token does not own/);
  assert.equal((await git(first.json.worktreePath, "status", "--porcelain")).stdout, "");
  assert.equal((await git(second.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), secondHead);
});

test("refuses a session from another repository inside a different session's worktree", async (t) => {
  const fixture = await createFixture(t);
  const other = await createFixture(t);
  // Both repositories share one worktree root, so the other session is
  // discoverable from anywhere; only the worktree cwd stands in may act.
  const mine = await lifecycle(fixture, fixture.control, "prepare", { slug: "mine" });
  const theirs = await lifecycle(fixture, other.control, "prepare", { slug: "theirs" });

  const result = await lifecycle(
    fixture,
    mine.json.worktreePath,
    "sync",
    { session: theirs.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /session token does not own/);
  const fromOutside = await lifecycle(fixture, other.control, "sync", { session: theirs.json.sessionId });
  assert.equal(fromOutside.json.operation, "sync");
});

test("refuses to rewrite a branch published outside the owning lifecycle", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "external publish" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await git(prepared.json.worktreePath, "push", "--quiet", "origin", prepared.json.branch);
  const featureHead = (await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await advanceRemote(fixture);

  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /published outside this session/);
  assert.equal((await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), featureHead);
});

test("refuses and preserves dirty implementation state during synchronization", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "dirty feature" });
  const dirtyPath = path.join(prepared.json.worktreePath, "feature.txt");
  await writeFile(dirtyPath, "unfinished\n");
  await advanceRemote(fixture);

  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /implementation worktree contains uncommitted or untracked work/);
  assert.equal(await readFile(dirtyPath, "utf8"), "unfinished\n");
});

test("refuses rewritten upstream default-branch history", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "rewritten upstream" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await git(fixture.seed, "checkout", "--quiet", "--orphan", "replacement");
  await git(fixture.seed, "rm", "--quiet", "-rf", ".");
  await commit(fixture.seed, "replacement.txt", "replacement\n", "replacement root");
  await git(fixture.seed, "push", "--quiet", "--force", "origin", "HEAD:trunk");

  const featureHead = (await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim();
  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /default branch history was rewritten/);
  assert.equal((await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), featureHead);
});

test("aborts a conflicting synchronization and restores the implementation branch", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "conflicting sync" });
  const featureHead = await commit(
    prepared.json.worktreePath,
    "README.md",
    "feature version\n",
    "change readme in feature",
  );
  await commit(fixture.seed, "README.md", "upstream version\n", "change readme upstream");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");

  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /operation was aborted/);
  assert.equal((await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), featureHead);
  assert.equal((await git(prepared.json.worktreePath, "status", "--porcelain")).stdout, "");
  assert.equal(await readFile(path.join(prepared.json.worktreePath, "README.md"), "utf8"), "feature version\n");
});

test("merges current default history into a workflow-published follow-up branch", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "published followup" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  const published = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(published.json.published, true);
  const marked = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "mark-pr",
    { session: prepared.json.sessionId, url: "https://example.test/pull/1" },
  );
  assert.equal(marked.json.state, "pr-open");
  const worktreeList = (await git(fixture.control, "worktree", "list", "--porcelain")).stdout;
  assert.match(worktreeList, new RegExp(`worktree ${prepared.json.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(worktreeList, /locked Coding agent implementation/);
  const latest = await advanceRemote(fixture);

  const synchronized = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
  );
  assert.equal(synchronized.json.strategy, "merge");
  assert.equal(synchronized.json.requiresRevalidation, true);
  await git(prepared.json.worktreePath, "merge-base", "--is-ancestor", latest, "HEAD");
  const parents = (await git(prepared.json.worktreePath, "show", "-s", "--format=%P", "HEAD"))
    .stdout.trim().split(" ");
  assert.equal(parents.length, 2);
});

test("publish stops before pushing when a final synchronization changes the tree", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "publish guard" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  await advanceRemote(fixture);

  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(result.json.published, false);
  assert.equal(result.json.requiresRevalidation, true);
  assert.equal(result.json.requiresEvidence, true);
  const retry = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(retry.json.published, false);
  assert.equal(retry.json.requiresEvidence, true);
  assert.notEqual(await run("git", ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${prepared.json.branch}`], {
    allowedExitCodes: [0, 1, 128],
  }).then(({ code }) => code), 0);

  await recordEvidence(fixture, prepared);
  const published = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(published.json.published, true);
});

// Decision 0026: a sync that leaves the tree verify passed (nothing new on the
// default branch, or only what the branch already holds, as when the lower PR
// of a stack merges) must not cost another verify run.
test("publish pushes without a second verify when the sync leaves the verified tree unchanged", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "same tree" });
  const { worktreePath, sessionId } = prepared.json;
  await commit(worktreePath, "lower.txt", "lower\n", "the lower PR's change");
  await commit(worktreePath, "own.txt", "own\n", "this PR's change");
  await recordEvidence(fixture, prepared);
  const verifiedTree = (await git(worktreePath, "rev-parse", "HEAD^{tree}")).stdout.trim();
  // The lower PR lands on trunk with identical content (a squash merge).
  await commit(fixture.seed, "lower.txt", "lower\n", "squash of the lower PR");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");

  const published = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(published.json.strategy, "rebase");
  assert.equal(published.json.requiresRevalidation, false);
  assert.equal(published.json.published, true);
  assert.equal((await git(worktreePath, "rev-parse", "HEAD^{tree}")).stdout.trim(), verifiedTree);

  // Published history takes a merge; the same holds when its tree is unchanged.
  await commit(fixture.seed, "own.txt", "own\n", "the same change, landed elsewhere");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  await commit(worktreePath, "more.txt", "more\n", "a follow-up");
  await recordEvidence(fixture, prepared);
  const merged = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(merged.json.strategy, "merge");
  assert.equal(merged.json.requiresRevalidation, false);
  assert.equal(merged.json.published, true);
  const unchanged = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(unchanged.json.strategy, "unchanged");
  assert.equal(unchanged.json.published, true);
});

test("checks and publishes against a distinct configured push URL", async (t) => {
  const fixture = await createFixture(t);
  const fork = path.join(fixture.root, "fork.git");
  await run("git", ["init", "--quiet", "--bare", fork]);
  await git(fixture.control, "remote", "set-url", "--add", "--push", "origin", fork);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "triangular workflow" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);

  const published = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(published.json.published, true);
  assert.equal(await run("git", ["--git-dir", fork, "show-ref", "--verify", `refs/heads/${prepared.json.branch}`], {
    allowedExitCodes: [0, 1, 128],
  }).then(({ code }) => code), 0);
  assert.notEqual(await run("git", ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${prepared.json.branch}`], {
    allowedExitCodes: [0, 1, 128],
  }).then(({ code }) => code), 0);
});

test("canonicalizes a relative remote for the external worktree", async (t) => {
  const fixture = await createFixture(t);
  await git(fixture.control, "remote", "set-url", "origin", "../remote.git");
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "relative remote" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);

  const published = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(published.json.published, true);
  assert.equal(await run("git", ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${prepared.json.branch}`], {
    allowedExitCodes: [0, 1, 128],
  }).then(({ code }) => code), 0);
});

test("redacts credentials and query values from remote failure diagnostics", async (t) => {
  const fixture = await createFixture(t);
  await git(
    fixture.control,
    "remote",
    "set-url",
    "origin",
    "https://user:secret@127.0.0.1:9/repository.git?token=hidden",
  );

  const result = await lifecycle(
    fixture,
    fixture.control,
    "prepare",
    { slug: "redacted remote" },
    [2],
  );
  assert.doesNotMatch(result.stderr, /secret|hidden/);
  assert.match(result.stderr, /redacted/);
});

test("retains pending ownership when the remote ref changes during publication", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "ambiguous push" });
  const featureHead = await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  const hook = path.join(fixture.remote, "hooks", "post-receive");
  await writeFile(hook, `#!/bin/sh
while read old new ref; do
  case "$ref" in
    refs/heads/agent/*)
      git update-ref "$ref" "$(git rev-parse refs/heads/trunk)" "$new"
      ;;
  esac
done
`);
  await chmod(hook, 0o755);

  const result = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(result.stderr, /publication outcome is ambiguous/);
  assert.equal((await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim(), featureHead);

  const retry = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "sync",
    { session: prepared.json.sessionId },
    [2],
  );
  assert.match(retry.stderr, /incomplete publication operation/);
});

async function withEnvGitignore(t) {
  const fixture = await createFixture(t);
  await commit(fixture.seed, ".env.example", "template\n", "env template");
  await writeFile(path.join(fixture.seed, ".gitignore"), ".env*\nscratch.txt\n", "utf8");
  await git(fixture.seed, "add", ".gitignore");
  await git(fixture.seed, "commit", "--quiet", "-m", "ignore local env files");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  return fixture;
}

test("provisions gitignored env files from the control checkout into the new worktree", async (t) => {
  const fixture = await withEnvGitignore(t);
  await writeFile(path.join(fixture.control, ".env"), "LOCAL=control\n", "utf8");
  await writeFile(path.join(fixture.control, ".env.dev"), "DEV=1\n", "utf8");
  await writeFile(path.join(fixture.control, "scratch.txt"), "ignored but not env\n", "utf8");

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "env provisioning" });

  assert.deepEqual(prepared.json.provisionedEnv, [".env", ".env.dev"]);
  assert.equal(
    await readFile(path.join(prepared.json.worktreePath, ".env"), "utf8"),
    "LOCAL=control\n",
  );
  assert.equal(
    await readFile(path.join(prepared.json.worktreePath, ".env.dev"), "utf8"),
    "DEV=1\n",
  );
  assert.equal(
    await readFile(path.join(prepared.json.worktreePath, ".env.example"), "utf8"),
    "template\n",
  );
  assert.equal((await pathExists(path.join(prepared.json.worktreePath, "scratch.txt"))), false);
  assert.equal((await git(prepared.json.worktreePath, "status", "--porcelain")).stdout, "");
});

test("a repository without local env files is unaffected by provisioning", async (t) => {
  const fixture = await withEnvGitignore(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "no env files" });

  assert.deepEqual(prepared.json.provisionedEnv, []);
});

test("lifecycle operations resolve the owned worktree from session metadata in any cwd", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "cwd free" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await advanceRemote(fixture);

  const synchronized = await lifecycle(
    fixture,
    fixture.control,
    "sync",
    { session: prepared.json.sessionId },
  );
  assert.equal(synchronized.json.operation, "sync");
  assert.equal(synchronized.json.strategy, "rebase");

  const verified = await lifecycle(
    fixture,
    fixture.control,
    "verify",
    { session: prepared.json.sessionId },
  );
  assert.equal(verified.json.operation, "verify");
  assert.equal(verified.json.passed, true);
});

test("an unknown session fails deterministically from any location", async (t) => {
  const fixture = await createFixture(t);
  await lifecycle(fixture, fixture.control, "prepare", { slug: "owned session" });

  const result = await lifecycle(
    fixture,
    fixture.control,
    "sync",
    { session: "does-not-exist" },
    [2],
  );
  assert.match(result.stderr, /no implementation worktree for this session/);
});

test("info and list expose retained workspace summaries", async (t) => {
  const fixture = await createFixture(t);
  await lifecycle(fixture, fixture.control, "prepare", { slug: "summary one" });
  const second = await lifecycle(fixture, fixture.control, "prepare", { slug: "summary two" });

  const info = await lifecycle(
    fixture,
    fixture.control,
    "info",
    { session: second.json.sessionId },
  );
  assert.equal(info.json.operation, "info");
  assert.equal(info.json.reviewTool, "ocr", "the default review tool");
  assert.equal(info.json.worktreePath, second.json.worktreePath);
  assert.equal(info.json.branch, second.json.branch);

  const list = await lifecycle(fixture, fixture.control, "list");
  assert.equal(list.json.workspaces.length, 2);
  assert.ok(list.json.workspaces.every((workspace) => workspace.worktreePath && workspace.branch));
});

async function ghStub(t) {
  const stubDirectory = await mkdtemp(path.join(os.tmpdir(), "implementation-workspace-gh-"));
  t.after(() => rm(stubDirectory, { recursive: true, force: true }));
  const stub = path.join(stubDirectory, "gh");
  await writeFile(stub, `#!/bin/sh
echo "$*" >> "\${GH_STUB_DIR}/calls"
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  if [ -f "\${GH_STUB_DIR}/job-$4.log" ]; then cat "\${GH_STUB_DIR}/job-$4.log"; exit 0; fi
  echo "gh: no log for job $4" >&2
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  merged="\${GH_STUB_DIR}/merged-\$(printf %s "$4" | tr / _).json"
  if [ -f "$merged" ]; then cat "$merged"; else echo "[]"; fi
  exit 0
fi
case "$*" in "api --method PUT "*/artifacts/*)
  cat > "\${GH_STUB_DIR}/artifact.json"
  echo '{"number":4,"name":"Visual tour"}'
  exit 0;;
esac
if [ "$1" = "api" ]; then
  if [ -f "\${GH_STUB_DIR}/check-runs.json" ]; then cat "\${GH_STUB_DIR}/check-runs.json"; exit 0; fi
  echo "gh: check runs not configured" >&2
  exit 1
fi
pr=""
for arg in "$@"; do
  case "$arg" in */pull/*) pr="\${arg##*/pull/}";; esac
done
case "$pr" in ""|*[!0-9]*)
  echo "gh: unresolvable pull request from arguments" >&2
  exit 1
;; esac
if [ ! -f "\${GH_STUB_DIR}/\${pr}" ]; then
  echo "gh: state not configured for pr \${pr}" >&2
  exit 1
fi
state="\$(cat "\${GH_STUB_DIR}/\${pr}")"
if [ "$2" = "edit" ]; then exit 0; fi
if [ "$2" = "checks" ]; then
  case "$*" in *--watch*) exit 0;; esac
  if [ ! -f "\${GH_STUB_DIR}/\${pr}.checks" ]; then echo "no checks reported on the 'x' branch" >&2; exit 1; fi
  cat "\${GH_STUB_DIR}/\${pr}.checks"
  exit 0
fi
case "$*" in *comments,reviews*)
  if [ -f "\${GH_STUB_DIR}/\${pr}.discussion" ]; then cat "\${GH_STUB_DIR}/\${pr}.discussion"; exit 0; fi
  echo "gh: discussion not configured" >&2; exit 1;;
esac
base="trunk"
if [ -f "\${GH_STUB_DIR}/\${pr}.base" ]; then base="\$(cat "\${GH_STUB_DIR}/\${pr}.base")"; fi
if [ -f "\${GH_STUB_DIR}/\${pr}.head" ]; then
  read -r headRef headOid < "\${GH_STUB_DIR}/\${pr}.head"
  printf '{"state":"%s","headRefName":"%s","headRefOid":"%s","baseRefName":"%s"}\\n' "$state" "$headRef" "$headOid" "$base"
  exit 0
fi
if [ "$state" = "MERGED" ] && [ -f "\${GH_STUB_DIR}/\${pr}.merge" ]; then
  mergeOid="\$(cat "\${GH_STUB_DIR}/\${pr}.merge")"
  printf '{"state":"MERGED","mergeCommit":{"oid":"%s"}}\\n' "$mergeOid"
  exit 0
fi
printf '{"state":"%s"}\\n' "$state"
`, "utf8");
  await chmod(stub, 493);
  return stubDirectory;
}

function ghEnv(stubDirectory) {
  return { PATH: `${stubDirectory}:${process.env.PATH ?? ""}`, GH_STUB_DIR: stubDirectory };
}

async function setGhState(stubDirectory, prNumber, state) {
  await writeFile(path.join(stubDirectory, String(prNumber)), state);
}

async function setGhHead(stubDirectory, prNumber, branch, sha) {
  await writeFile(path.join(stubDirectory, `${prNumber}.head`), `${branch} ${sha}\n`);
}

async function setGhMergeCommit(stubDirectory, prNumber, sha) {
  await writeFile(path.join(stubDirectory, `${prNumber}.merge`), sha);
}

async function publishAndMark(fixture, prepared, content = "feature\n", prNumber = 7, filename = "feature.txt") {
  await commit(prepared.json.worktreePath, filename, content, "feature");
  await recordEvidence(fixture, prepared);
  const published = await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "publish",
    { session: prepared.json.sessionId },
  );
  assert.equal(published.json.published, true);
  await lifecycle(
    fixture,
    prepared.json.worktreePath,
    "mark-pr",
    { session: prepared.json.sessionId, url: `https://example.test/pull/${prNumber}` },
  );
}

async function pretendMerged(fixture, prepared) {
  await git(fixture.seed, "fetch", "--quiet", "origin", prepared.json.branch);
  await git(fixture.seed, "merge", "--quiet", "--ff-only", `origin/${prepared.json.branch}`);
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
}

test("cleanup protects closed, dirty, and no-PR worktrees without touching them", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const first = await lifecycle(fixture, fixture.control, "prepare", { slug: "protect closed" });
  await publishAndMark(fixture, first);
  const second = await lifecycle(fixture, fixture.control, "prepare", { slug: "protect dirty" });
  await publishAndMark(fixture, second);
  await writeFile(path.join(second.json.worktreePath, "feature.txt"), "unfinished\n");
  const third = await lifecycle(fixture, fixture.control, "prepare", { slug: "protect no pr" });
  await setGhState(stub, 7, "CLOSED");

  const result = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  assert.equal(result.json.operation, "cleanup");
  const byPath = new Map(result.json.results.map((row) => [row.worktreePath, row]));
  const closed = byPath.get(first.json.worktreePath);
  assert.equal(closed.decision, "protect");
  assert.match(closed.reason, /closed but its history could not be established as consumed/);
  assert.equal(byPath.get(second.json.worktreePath).decision, "protect");
  assert.match(byPath.get(second.json.worktreePath).reason, /uncommitted or untracked work/);
  assert.equal(byPath.get(third.json.worktreePath).decision, "protect");
  assert.match(byPath.get(third.json.worktreePath).reason, /no recorded pull request/);
  assert.equal(result.json.removedCount, 0);
  for (const survivor of [first, second, third]) {
    assert.equal(await pathExists(survivor.json.worktreePath), true);
  }
});

test("cleanup dry-run reports decisions without removing anything", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "dry run" });
  await publishAndMark(fixture, prepared);
  await pretendMerged(fixture, prepared);
  await setGhState(stub, 7, "MERGED");

  const dryRun = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "true" },
    [0],
    ghEnv(stub),
  );
  assert.equal(dryRun.json.dryRun, true);
  assert.equal(dryRun.json.removedCount, 0);
  const dryRow = dryRun.json.results.find((row) => row.worktreePath === prepared.json.worktreePath);
  assert.equal(dryRow.decision, "remove");
  assert.equal(dryRow.prState, "MERGED");
  assert.match(dryRow.reason, /confirmed consumed/);
  assert.equal(await pathExists(prepared.json.worktreePath), true);
  assert.ok((await run("git", ["branch", "--list", prepared.json.branch], { cwd: fixture.control })).stdout.includes(prepared.json.branch));

  const removed = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  assert.equal(removed.json.removedCount, 1);
  assert.equal(await pathExists(prepared.json.worktreePath), false);
  assert.ok(!(await run("git", ["branch", "--list", prepared.json.branch], { cwd: fixture.control })).stdout.includes(prepared.json.branch));
});

test("cleanup removes a merged-PR worktree and protects a closed unmerged one", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const mergedScenario = await lifecycle(fixture, fixture.control, "prepare", { slug: "merged branch" });
  await publishAndMark(fixture, mergedScenario, "merged feature\n", 1);
  await pretendMerged(fixture, mergedScenario);
  await setGhState(stub, 1, "MERGED");

  const closedScenario = await lifecycle(fixture, fixture.control, "prepare", { slug: "closed branch" });
  await publishAndMark(fixture, closedScenario, "closed feature\n", 2);
  await setGhState(stub, 2, "CLOSED");

  const result = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  const byPath = new Map(result.json.results.map((row) => [row.worktreePath, row]));
  const merged = byPath.get(mergedScenario.json.worktreePath);
  assert.equal(merged.decision, "remove");
  assert.equal(merged.removed, true);
  assert.equal(merged.branchDeleted, true);
  const closed = byPath.get(closedScenario.json.worktreePath);
  assert.equal(closed.decision, "protect");
  assert.match(closed.reason, /not contained in the remote default branch/);
  assert.equal(await pathExists(closedScenario.json.worktreePath), true);
  assert.ok((await run("git", ["branch", "--list", closedScenario.json.branch], { cwd: fixture.control })).stdout.includes(closedScenario.json.branch));
});

test("cleanup removes a squash-merged PR worktree through the recorded merge commit", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "squash merge" });
  await publishAndMark(fixture, prepared);

  await git(fixture.seed, "fetch", "--quiet", "origin", prepared.json.branch);
  await git(fixture.seed, "merge", "--squash", `origin/${prepared.json.branch}`);
  await git(fixture.seed, "commit", "--quiet", "-m", "squash feature");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  const squashSha = (await git(fixture.seed, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(stub, 7, "MERGED");
  await setGhMergeCommit(stub, 7, squashSha);

  const result = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  const row = result.json.results.find((candidate) => candidate.worktreePath === prepared.json.worktreePath);
  assert.equal(row.decision, "remove");
  assert.equal(row.removed, true);
  assert.equal(row.branchRetained, true);
  assert.equal(row.branchDeleted, undefined);
  assert.equal(await pathExists(prepared.json.worktreePath), false);
});

test("cleanup protects a merged PR whose consumption cannot be proven from Git", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "unprovable merge" });
  await publishAndMark(fixture, prepared);
  await setGhState(stub, 7, "MERGED");

  const result = await lifecycle(
    fixture,
    fixture.control,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  const row = result.json.results.find((candidate) => candidate.worktreePath === prepared.json.worktreePath);
  assert.equal(row.decision, "protect");
  assert.match(row.reason, /could not be established as consumed/);
  assert.equal(await pathExists(prepared.json.worktreePath), true);
});

test("cleanup protects the worktree it is invoked from and undeterminable pull-request state", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await ghStub(t);
  const active = await lifecycle(fixture, fixture.control, "prepare", { slug: "active from here" });
  await publishAndMark(fixture, active);
  await pretendMerged(fixture, active);

  const result = await lifecycle(
    fixture,
    active.json.worktreePath,
    "cleanup",
    { "dry-run": "false" },
    [0],
    ghEnv(stub),
  );
  const row = result.json.results.find((candidate) => candidate.worktreePath === active.json.worktreePath);
  assert.equal(row.decision, "protect");
  assert.equal(await pathExists(active.json.worktreePath), true);
});

async function mergeIntoTrunk(fixture, prepared) {
  await git(fixture.seed, "fetch", "--quiet", "origin", prepared.json.branch);
  await git(fixture.seed, "merge", "--quiet", "--no-ff", "--no-edit", `origin/${prepared.json.branch}`);
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  return (await git(fixture.seed, "rev-parse", "HEAD")).stdout.trim();
}

test("prepare provides an evidence directory outside the worktree that cleanup removes", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "evidence home" });
  const { evidenceDir, worktreePath, sessionId } = prepared.json;

  assert.equal(evidenceDir, `${worktreePath}.evidence`);
  assert.equal(await pathExists(evidenceDir), true);
  assert.ok(!evidenceDir.startsWith(`${worktreePath}${path.sep}`));
  // Playwright writes screenshots into browser.outputDir, which defaults to the
  // worktree root, so rendered QA can save straight into evidenceDir.
  const { config } = await loadConfig({ file: fixture.config });
  assert.ok(evidenceDir.startsWith(`${config.browser.outputDir}${path.sep}`), `${evidenceDir} is outside ${config.browser.outputDir}`);
  const info = await lifecycle(fixture, fixture.control, "info", { session: sessionId });
  assert.equal(info.json.evidenceDir, evidenceDir);

  // Evidence written there must not block the clean-tree lifecycle gates.
  await writeFile(path.join(evidenceDir, "desktop.png"), "png");
  await publishAndMark(fixture, prepared);
  await pretendMerged(fixture, prepared);
  await setGhState(fixture.gh, 7, "MERGED");
  const result = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  assert.equal(result.json.removedCount, 1);
  assert.equal(await pathExists(worktreePath), false);
  assert.equal(await pathExists(evidenceDir), false);
});

test("prepare sweeps consumed workspaces and keeps everything it cannot prove safe", async (t) => {
  const fixture = await withEnvGitignore(t);
  // An in-progress session in another terminal: no PR recorded yet.
  const concurrent = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep concurrent" });

  const open = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep open" });
  await publishAndMark(fixture, open, "open\n", 1, "open.txt");

  const dirty = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep dirty" });
  await publishAndMark(fixture, dirty, "dirty\n", 2, "dirty.txt");
  await mergeIntoTrunk(fixture, dirty);
  await writeFile(path.join(dirty.json.worktreePath, "dirty.txt"), "unfinished\n");

  const consumed = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep consumed" });
  await publishAndMark(fixture, consumed, "consumed\n", 3, "consumed.txt");
  await mergeIntoTrunk(fixture, consumed);

  const extra = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep extra" });
  await publishAndMark(fixture, extra, "extra\n", 4, "extra.txt");
  const extraMerge = await mergeIntoTrunk(fixture, extra);
  await commit(extra.json.worktreePath, "local-only.txt", "local\n", "unpublished local work");

  // PR states become visible only now, so earlier prepares kept everything.
  await setGhState(fixture.gh, 1, "OPEN");
  await setGhState(fixture.gh, 2, "MERGED");
  await setGhState(fixture.gh, 3, "MERGED");
  await setGhState(fixture.gh, 4, "MERGED");
  await setGhMergeCommit(fixture.gh, 4, extraMerge);

  const next = await lifecycle(fixture, fixture.control, "prepare", { slug: "sweep next" });
  const { removed, kept } = next.json.cleanup;
  const keptReason = (prepared) => kept.find((row) => row.worktreePath === prepared.json.worktreePath)?.reason;
  assert.match(keptReason(open), /pull request is open/);
  assert.match(keptReason(dirty), /uncommitted or untracked work/);
  assert.match(keptReason(concurrent), /no recorded pull request/);

  const consumedRow = removed.find((row) => row.worktreePath === consumed.json.worktreePath);
  assert.equal(consumedRow.branchDeleted, true);
  assert.equal(await pathExists(consumed.json.worktreePath), false);
  assert.equal(await pathExists(consumed.json.evidenceDir), false);

  const extraRow = removed.find((row) => row.worktreePath === extra.json.worktreePath);
  assert.equal(extraRow.branchDeleted, false);
  assert.ok(extraRow.branchRetainedReason);
  assert.equal(await pathExists(extra.json.worktreePath), false);
  assert.ok((await git(fixture.control, "branch", "--list", extra.json.branch)).stdout.includes(extra.json.branch));

  assert.equal(removed.length, 2);
  for (const survivor of [open, dirty, concurrent, next]) {
    assert.equal(await pathExists(survivor.json.worktreePath), true);
  }
});

test("prepare keeps workspaces and still succeeds when gh cannot report state", async (t) => {
  const fixture = await withEnvGitignore(t);
  const merged = await lifecycle(fixture, fixture.control, "prepare", { slug: "gh failure" });
  await publishAndMark(fixture, merged);
  await pretendMerged(fixture, merged);
  // The fixture's gh stub has no state for this PR, so it exits non-zero.

  const next = await lifecycle(fixture, fixture.control, "prepare", { slug: "after gh failure" });
  assert.equal(next.code, 0);
  assert.equal(next.json.cleanup.removed.length, 0);
  const row = next.json.cleanup.kept.find((candidate) => candidate.worktreePath === merged.json.worktreePath);
  assert.match(row.reason, /could not determine pull request state/);
  assert.equal(await pathExists(merged.json.worktreePath), true);
});

test("publish records the receipt for the verified tree without a separate command and requires a new verify when the tree changes", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "publish guidance" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");

  const missing = await lifecycle(fixture, prepared.json.worktreePath, "publish", { session: prepared.json.sessionId });
  assert.equal(missing.json.requiresEvidence, true);
  assert.equal(missing.json.requiresVerify, true);
  assert.equal(missing.json.requiresRevalidation, false);
  assert.match(missing.json.nextAction, /ibni verify --session/);

  const verified = await verify(fixture, prepared);
  const published = await lifecycle(fixture, prepared.json.worktreePath, "publish", { session: prepared.json.sessionId });
  assert.equal(published.json.published, true);
  assert.equal(published.json.headSha, verified.json.headSha);
  const info = await lifecycle(fixture, fixture.control, "info", { session: prepared.json.sessionId });
  assert.equal(info.json.evidenceTreeSha, verified.json.treeSha);
  assert.ok(info.json.evidenceRecordedAt);

  await advanceRemote(fixture);
  const stale = await lifecycle(fixture, prepared.json.worktreePath, "publish", { session: prepared.json.sessionId });
  assert.equal(stale.json.requiresRevalidation, true);
  assert.equal(stale.json.requiresVerify, true);
  assert.match(stale.json.nextAction, /ibni verify --session .*publish again/);
  assert.equal((await lifecycle(fixture, fixture.control, "info", { session: prepared.json.sessionId })).json.evidenceTreeSha, null);
});

// The configured URL names a forge repository while insteadOf routes the
// transport to the local bare remote, as a credential helper or mirror would.
async function useForgeRemote(fixture, url) {
  await git(fixture.control, "config", `url.${fixture.remote}.insteadOf`, url);
  await git(fixture.control, "remote", "set-url", "origin", url);
}

async function useGithubRemote(fixture) {
  await useForgeRemote(fixture, "https://github.com/acme/widgets.git");
}

// A remote that is a plain local path names no forge.
async function useLocalRemote(fixture) {
  await git(fixture.control, "remote", "set-url", "origin", fixture.remote);
}

async function mediaTree(fixture) {
  const listing = await run("git", ["--git-dir", fixture.remote, "ls-tree", "-r", "--name-only", "pr-media"], {
    allowedExitCodes: [0, 128],
  });
  return listing.code === 0 ? listing.stdout.trim().split("\n").filter(Boolean) : [];
}

async function mediaParents(fixture) {
  return (await run("git", ["--git-dir", fixture.remote, "show", "-s", "--format=%P", "pr-media"])).stdout.trim();
}

test("publish-media commits evidence to pr-media without touching the feature branch or control checkout", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "media demo" });
  const { evidenceDir, worktreePath, sessionId, branch } = prepared.json;
  const featureHead = await commit(worktreePath, "feature.txt", "feature\n", "feature");
  const controlHead = (await git(fixture.control, "rev-parse", "HEAD")).stdout.trim();
  await writeFile(path.join(evidenceDir, "after-home-desktop.png"), "png");
  await writeFile(path.join(evidenceDir, "review-background.md"), "private context");

  const first = await lifecycle(fixture, worktreePath, "publish-media", { session: sessionId });
  assert.deepEqual(first.json.files.map((file) => file.path), [`${branch}/after-home-desktop.png`]);
  assert.equal(
    first.json.files[0].url,
    `https://github.com/acme/widgets/blob/${first.json.commit}/agent/media-demo/after-home-desktop.png?raw=true`,
  );
  assert.deepEqual(await mediaTree(fixture), [`${branch}/after-home-desktop.png`]);
  assert.equal(await mediaParents(fixture), "", "the first media commit is an orphan");

  await writeFile(path.join(evidenceDir, "after-home-mobile.png"), "png");
  const second = await lifecycle(fixture, fixture.control, "publish-media", { session: sessionId, files: "after-home-mobile.png" });
  assert.equal(await mediaParents(fixture), first.json.commit, "later media commits are additive");
  assert.equal(second.json.files.length, 1);
  assert.equal((await mediaTree(fixture)).length, 2);

  assert.equal((await git(worktreePath, "rev-parse", "HEAD")).stdout.trim(), featureHead);
  assert.equal((await git(worktreePath, "status", "--porcelain")).stdout, "");
  assert.equal((await git(fixture.control, "rev-parse", "HEAD")).stdout.trim(), controlHead);
  assert.equal((await git(fixture.control, "status", "--porcelain")).stdout, "");
  assert.equal((await git(fixture.control, "branch", "--list", "pr-media")).stdout, "");
  assert.notEqual(await run("git", ["--git-dir", fixture.remote, "show-ref", "--verify", `refs/heads/${branch}`], {
    allowedExitCodes: [0, 1, 128],
  }).then(({ code }) => code), 0, "the feature branch is not pushed");
});

test("publish-media refuses files outside evidenceDir and non-media files", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "media guard" });
  const { evidenceDir, sessionId } = prepared.json;
  const outside = path.join(fixture.root, "outside.png");
  await writeFile(outside, "png");
  await writeFile(path.join(evidenceDir, "notes.md"), "notes");
  await symlink(outside, path.join(evidenceDir, "escape.png"));

  for (const files of ["../../outside.png", outside, "escape.png"]) {
    const result = await lifecycle(fixture, fixture.control, "publish-media", { session: sessionId, files }, [2]);
    assert.match(result.stderr, /outside evidenceDir/);
  }
  const notes = await lifecycle(fixture, fixture.control, "publish-media", { session: sessionId, files: "notes.md" }, [2]);
  assert.match(notes.stderr, /non-media file/);
  assert.deepEqual(await mediaTree(fixture), []);
});

test("publish-media explains when the remote is not on a known forge", async (t) => {
  const fixture = await createFixture(t);
  await useLocalRemote(fixture);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "media local" });
  await writeFile(path.join(prepared.json.evidenceDir, "shot.png"), "png");
  const result = await lifecycle(fixture, fixture.control, "publish-media", { session: prepared.json.sessionId }, [2]);
  assert.match(result.stderr, /needs a GitHub or GitLab remote/);
});

// A published session with an open github.com pull request at its head.
async function openPullRequest(t, slug) {
  const fixture = await createFixture(t);
  await commit(fixture.seed, "price.js", "const a = 1;\nconst total = price;\nconst z = 1;\n", "price");
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug });
  const session = prepared.json.sessionId;
  const run = (operation, options = {}, codes = [0]) => lifecycle(fixture, fixture.control, operation, { session, ...options }, codes);
  const push = async (filename, content) => {
    const sha = await commit(prepared.json.worktreePath, filename, content, "change");
    await verify(fixture, prepared);
    const published = await run("publish");
    assert.equal(published.json.published, true);
    await setGhState(fixture.gh, 7, "OPEN");
    await setGhHead(fixture.gh, 7, prepared.json.branch, sha);
    return { sha, published };
  };
  const { sha } = await push("price.js", "const a = 1;\nconst total = price < 0 ? 0 : price;\nconst z = 1;\n");
  const marked = await run("mark-pr", { url: "https://github.com/acme/widgets/pull/7" });
  const writeTour = (body) => writeFile(path.join(prepared.json.evidenceDir, "tour.json"), body);
  const sent = async () => JSON.parse(await readFile(path.join(fixture.gh, "artifact.json"), "utf8"));
  return { fixture, prepared, run, push, sha, marked, writeTour, sent };
}

// The smallest tour with a map: one component in the repository, one outside it.
const tourWith = (changes = {}, component = {}) => JSON.stringify({
  title: "Prices", summary: "Prices stop at zero.",
  stages: [
    { name: "Shop", components: [{ id: "price", name: "Price", role: "Sets the total", does: "Works out the total.", files: ["price.js"], ...component }] },
    { name: "Elsewhere", components: [{ id: "bank", name: "Bank", role: "Takes the money", does: "Charges the total." }] },
  ],
  steps: [{ from: "price", to: "bank", carries: "The total", says: "The price passes on." }],
  ...changes,
});

test("publish-tour puts the committed code, evidence images and Git's own labels on the pull request", async (t) => {
  const { fixture, prepared, run, sha, writeTour, sent } = await openPullRequest(t, "tour demo");
  await writeFile(path.join(prepared.json.evidenceDir, "after.png"), "png");
  // Uncommitted code must not reach the page: it is not what the pull request holds.
  await writeFile(path.join(prepared.json.worktreePath, "price.js"), "uncommitted\n".repeat(3));
  await writeTour(tourWith(
    { summary: "Never `<0`.", screens: [{ caption: "The cart", after: { image: "after.png", alt: "Cart" } }] },
    { lines: ["price.js#L1-L2", "before:price.js#L2"] },
  ));

  const result = await run("publish-tour");
  assert.equal(result.json.url, "https://github.com/acme/widgets/pull/7/artifacts/4");
  assert.match(await readFile(path.join(fixture.gh, "calls"), "utf8"), /^api --method PUT repos\/acme\/widgets\/pulls\/7\/artifacts\/Visual%20tour --input -$/m);
  const artifact = await sent();
  assert.equal(artifact.type, "embedded_html");
  assert.equal(artifact.commit_oid, sha);
  assert.match(artifact.body, /<code>&lt;0<\/code>/, "the agent's words are escaped");
  assert.match(artifact.body, /<img src="data:image\/png;base64,cG5n" alt="Cart">/);
  assert.match(artifact.body, /class="line "><i>1<\/i><b> <\/b><span>const a = 1;/, "an untouched line is not marked");
  assert.match(artifact.body, /class="line add"><i>2<\/i><b>\+<\/b><span>const total = price &lt; 0 \? 0 : price;/);
  assert.match(artifact.body, /class="line del"><i>2<\/i><b>-<\/b><span>const total = price;/);
  assert.doesNotMatch(artifact.body, /uncommitted/);
});

test("a tour's parts are labelled from what the pull request did to their files", async (t) => {
  const { run, push, writeTour, sent } = await openPullRequest(t, "tour labels");
  await push("added.js", "added\n");
  const label = async (files) => {
    await writeTour(tourWith({}, { files }));
    await run("publish-tour");
    return (await sent()).body.match(/<label class="node (\w+)" data-on="c-price/)[1];
  };
  assert.equal(await label(["price.js"]), "changed");
  assert.equal(await label(["added.js"]), "new");
  assert.equal(await label(["price.js", "added.js"]), "changed", "a new file in an existing part is a change to it");
  assert.equal(await label(["README.md"]), "same");
  assert.equal(await label(undefined), "outside");
});

test("a tour's line counts keep tests apart and own up to what the map leaves out", async (t) => {
  const { prepared, run, push, writeTour, sent } = await openPullRequest(t, "tour counts");
  await mkdir(path.join(prepared.json.worktreePath, "shop"));
  await push("shop/till.js", "one\ntwo\n");
  await push("shop/till.test.js", "one\ntwo\nthree\n");
  await push("elsewhere.js", "one\ntwo\nthree\nfour\n");
  await writeTour(tourWith({}, { files: ["price.js", "shop/"] }));
  await run("publish-tour");
  const { body } = await sent();
  const count = (pattern) => body.match(new RegExp(`${pattern}.*?<span class="plus">\\+(\\d+)</span>`))?.[1];
  assert.equal(count('class="node changed" data-on="c-price'), "3", "one line in price.js and two in till.js, without till.test.js");
  assert.equal(count("<span>Not on the map</span>"), "4");
  assert.equal(count("<span>Tests</span>"), "3");
});

test("publish-tour refuses a tour that is wrong or too much to take in, naming what to change", async (t) => {
  const { fixture, prepared, run, writeTour } = await openPullRequest(t, "tour guard");
  await writeFile(path.join(fixture.root, "outside.png"), "png");
  const step = { from: "price", to: "bank", carries: "x", says: "x" };
  const refused = [
    ["{", /not valid JSON/],
    [tourWith({ titel: "x" }), /unknown field "titel"/],
    [tourWith({ summary: "x".repeat(241) }), /keep it to 240/],
    [tourWith({ steps: Array(9).fill(step) }), /tour\.steps must be a list of 1 to 8/],
    [tourWith({ steps: [{ ...step, to: "shop" }] }), /"shop", which is no component's id/],
    [tourWith({ steps: [{ ...step, to: "price" }] }), /to itself/],
    [tourWith({ stages: undefined, changes: [{ what: "x", before: "x", after: "x" }] }), /both stages and steps/],
    [JSON.stringify({ title: "x", summary: "x" }), /shows nothing/],
    [tourWith({ screens: [{ caption: "x", after: { image: "../../outside.png", alt: "x" } }] }), /outside evidenceDir/],
    [tourWith({ screens: [{ caption: "x", after: { image: "after.png" } }] }), /alt must be text/],
    [tourWith({}, { files: ["prices.js"] }), /in neither commit/],
    [tourWith({}, { lines: ["price.js#L2-L9"] }), /outside the file's 3 lines/],
    [tourWith({}, { lines: ["added.js#L1"] }), /not in the published commit/],
    [tourWith({ summary: `ghp_${"a1".repeat(12)}` }), /secret \(GitHub token\)/],
  ];
  for (const [source, reason] of refused) {
    await writeTour(source);
    assert.match((await run("publish-tour", {}, [2])).stderr, reason);
  }
  const lonely = JSON.parse(tourWith());
  lonely.stages[1].components.push({ id: "idle", name: "Idle", role: "x", does: "x" });
  await writeTour(JSON.stringify(lonely));
  assert.match((await run("publish-tour", {}, [2])).stderr, /no step touches the component "idle"/);
  assert.equal(await pathExists(path.join(fixture.gh, "artifact.json")), false, "nothing was sent");
  // Words about secrets are not secrets.
  await writeTour(tourWith({ summary: "token: the session id" }));
  assert.equal((await run("publish-tour")).json.published, true);
});

test("the tour's map never draws a step through a part it does not touch", () => {
  // Every pair of parts at once, in both directions, on maps of each width.
  for (const sizes of [[2, 2], [3, 1, 2], [1, 3, 2], [2, 1, 3, 2], [4, 1, 1, 3]]) {
    const stages = sizes.map((size, column) => ({ components: Array.from({ length: size }, (_, row) => ({ id: `${column}-${row}` })) }));
    const ids = stages.flatMap((stage) => stage.components.map(({ id }) => id));
    const steps = ids.flatMap((from) => ids.filter((to) => to !== from).map((to) => ({ from, to })));
    const { nodes, routes, height } = layoutMap(stages, steps);
    routes.forEach(({ points }, index) => {
      const { from, to } = steps[index];
      const onSide = ([x, y], id) => {
        const box = nodes.get(id);
        return [box.x, box.x + box.width].some((side) => Math.abs(side - x) < 0.01) && y > box.y && y < box.y + box.height;
      };
      assert.ok(onSide(points[0], from) && onSide(points.at(-1), to), `${from} to ${to} joins its two parts`);
      points.slice(1).forEach(([x2, y2], segment) => {
        const [x1, y1] = points[segment];
        assert.ok(Math.max(y1, y2) <= height, `${from} to ${to} stays on the map`);
        for (const [id, box] of nodes) {
          const through = Math.max(x1, x2) > box.x + 0.01 && Math.min(x1, x2) < box.x + box.width - 0.01
            && Math.max(y1, y2) > box.y && Math.min(y1, y2) < box.y + box.height;
          assert.ok(!through, `${from} to ${to} passes through ${id}`);
        }
      });
    });
  }
});

test("a later push asks for a fresh tour, and mark-pr asks for the first one", async (t) => {
  const { run, push, marked, writeTour, sent } = await openPullRequest(t, "tour stale");
  assert.match(marked.json.nextAction, /ibni publish-tour/);
  await writeTour(tourWith());
  await run("publish-tour");
  assert.equal((await run("mark-pr", { url: "https://github.com/acme/widgets/pull/7" })).json.nextAction, undefined);

  const second = await push("more.js", "more\n");
  assert.match(second.published.json.nextAction, /ibni publish-tour/);
  await run("publish-tour");
  assert.equal((await sent()).commit_oid, second.sha);
  assert.equal((await run("publish")).json.nextAction, undefined);
});

test("publish-tour refuses when the pull request shows another commit", async (t) => {
  const { fixture, prepared, run, writeTour } = await openPullRequest(t, "tour behind");
  await writeTour(tourWith());
  await commit(prepared.json.worktreePath, "later.js", "later\n", "not pushed");
  assert.match((await run("publish-tour", {}, [2])).stderr, /is not local HEAD/);
  assert.equal(await pathExists(path.join(fixture.gh, "artifact.json")), false);
});

test("a stacked pull request's tour maps only its own files", async (t) => {
  const { fixture, prepared, run, sha, push, writeTour, sent } = await openPullRequest(t, "tour stack");
  await git(prepared.json.worktreePath, "push", "--quiet", "origin", `${sha}:refs/heads/lower`);
  await push("upper.js", "upper\n");
  await writeTour(JSON.stringify({ title: "Upper", summary: "Upper.", changes: [{ what: "x", before: "x", after: "x" }] }));
  await run("publish-tour");
  assert.match((await sent()).body, /<code>price\.js<\/code>/, "against the default branch both files are mapped");
  await writeFile(path.join(fixture.gh, "7.base"), "lower");
  await run("publish-tour");
  const { body } = await sent();
  assert.match(body, /<code>upper\.js<\/code>/);
  assert.doesNotMatch(body, /price\.js/);
});

test("cleanup removes a removed workspace's media folder in one additive commit", async (t) => {
  const fixture = await withEnvGitignore(t);
  const merged = await lifecycle(fixture, fixture.control, "prepare", { slug: "media merged" });
  const open = await lifecycle(fixture, fixture.control, "prepare", { slug: "media open" });
  for (const prepared of [merged, open]) {
    await writeFile(path.join(prepared.json.evidenceDir, "after.png"), "png");
    await lifecycle(fixture, fixture.control, "publish-media", { session: prepared.json.sessionId });
  }
  await publishAndMark(fixture, merged, "merged\n", 1, "merged.txt");
  await publishAndMark(fixture, open, "open\n", 2, "open.txt");
  await mergeIntoTrunk(fixture, merged);
  await setGhState(fixture.gh, 1, "MERGED");
  await setGhState(fixture.gh, 2, "OPEN");
  const before = (await run("git", ["--git-dir", fixture.remote, "rev-parse", "pr-media"])).stdout.trim();

  const next = await lifecycle(fixture, fixture.control, "prepare", { slug: "media next" });
  assert.equal(next.json.cleanup.removed.length, 1);
  assert.deepEqual(next.json.cleanup.media, [{ branches: [merged.json.branch], removed: true }]);
  assert.deepEqual(await mediaTree(fixture), [`${open.json.branch}/after.png`]);
  assert.equal(await mediaParents(fixture), before);
});

test("the tool and every subcommand answer --help and -h with exit 0", async (t) => {
  const fixture = await createFixture(t);
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const result = await run(process.execPath, [cli, ...args], { cwd: fixture.root });
    assert.match(result.stdout, /^Usage: ibni <command>/);
    for (const name of Object.keys(COMMANDS)) assert.match(result.stdout, new RegExp(`^  ${name} `, "m"));
  }
  // Enumerated from the registry, so a subcommand without help fails here.
  for (const name of Object.keys(COMMANDS)) {
    for (const args of [[name, "--help"], [name, "-h"], ["help", name], [name, "--session", "x", "--help"]]) {
      const result = await run(process.execPath, [cli, ...args], { cwd: fixture.root });
      assert.equal(result.code, 0);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, new RegExp(`^Usage: ibni ${name}\\b`), `${args.join(" ")}`);
      assert.match(result.stdout, /^Why: \S.+$/m, `${name} --help says why it exists`);
    }
  }
  const media = await run(process.execPath, [cli, "publish-media", "--help"], { cwd: fixture.root });
  for (const extension of MEDIA_EXTENSIONS) assert.ok(media.stdout.includes(extension), `publish-media help lists ${extension}`);
  const unknown = await run(process.execPath, [cli, "unknown", "--help"], { cwd: fixture.root, allowedExitCodes: [2] });
  assert.match(unknown.stderr, /expected prepare, setup, verify, sync, /);
});

test("session commands find their workspace from evidenceDir and from outside any repository", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "anywhere" });
  const { evidenceDir, sessionId, worktreePath } = prepared.json;
  await mkdir(path.join(evidenceDir, "shots"));
  await writeFile(path.join(evidenceDir, "shots", "after.png"), "png");
  await commit(worktreePath, "feature.txt", "feature\n", "feature");

  const media = await lifecycle(fixture, path.join(evidenceDir, "shots"), "publish-media", { session: sessionId });
  assert.deepEqual(media.json.files.map((file) => file.file), ["shots/after.png"]);
  const info = await lifecycle(fixture, evidenceDir, "info", { session: sessionId });
  assert.equal(info.json.worktreePath, worktreePath);
  const outside = await mkdtemp(path.join(os.tmpdir(), "ibni-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const synced = await lifecycle(fixture, outside, "sync", { session: sessionId });
  assert.equal(synced.json.operation, "sync");
  const unknown = await lifecycle(fixture, outside, "info", { session: "does-not-exist" }, [2]);
  assert.match(unknown.stderr, /no implementation worktree for this session/);
});

async function listen(port, host = "127.0.0.1") {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host }, resolve);
  });
  return server;
}

// Picks a contiguous range of free ports below Linux's ephemeral range
// (32768-60999) so concurrent tests never collide with ephemeral sockets.
async function findFreePortRange(size, startFrom = 21000) {
  const { allocatePortBlock } = await import("./lib/ports.mjs");
  const block = await allocatePortBlock({ first: startFrom, last: startFrom + 4000, blockSize: size }, []);
  return block.first;
}

const portsConfig = (fixture, ports, extra = {}) => writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { ports, ...extra } }));

// Break: a block overlapping a bound port or another workspace's block is
// handed out, so two workspaces' test servers collide.
test("prepare gives each workspace a free block of ports, skipping recorded and bound ones", async (t) => {
  const fixture = await createFixture(t);
  const busy = await findFreePortRange(30, 21000);
  const bound = await listen(busy);
  t.after(() => bound.close());
  await portsConfig(fixture, { first: busy, last: busy + 29, blockSize: 10 });

  const first = await lifecycle(fixture, fixture.control, "prepare", { slug: "port one" });
  const second = await lifecycle(fixture, fixture.control, "prepare", { slug: "port two" });
  // The first block holds the bound port, so the workspaces get the next two.
  assert.deepEqual([first.json.ports, second.json.ports], [
    { first: busy + 10, size: 10, last: busy + 19 },
    { first: busy + 20, size: 10, last: busy + 29 },
  ]);
  assert.equal(first.json.port, busy + 10);
  assert.equal(first.json.portEnv.PORT, String(busy + 10));
  assert.equal(first.json.portEnv.MEXXI_PORT_9, String(busy + 19));
  const info = await lifecycle(fixture, fixture.control, "info", { session: second.json.sessionId });
  assert.deepEqual([info.json.port, info.json.ports], [second.json.port, second.json.ports]);
  const list = await lifecycle(fixture, fixture.control, "list");
  assert.deepEqual(list.json.workspaces.map((workspace) => workspace.ports.first).sort(), [busy + 10, busy + 20]);

  const exhausted = await lifecycle(fixture, fixture.control, "prepare", { slug: "port none" }, [2]);
  assert.match(exhausted.stderr, /no free block of 10 ports between/);
  assert.equal((await git(fixture.control, "worktree", "list", "--porcelain")).stdout.match(/^worktree /gm).length, 3);
});

// Break: blocks are chosen under only the repository lock, so prepares in two
// repositories at once both take the first free block.
test("prepares in different repositories at once never share a block", async (t) => {
  const fixtures = await Promise.all([createFixture(t), createFixture(t), createFixture(t)]);
  const first = await findFreePortRange(60, 22000);
  const shared = { paths: { worktreeRoot: fixtures[0].worktrees }, workflow: { ports: { first, last: first + 59, blockSize: 10 } } };
  for (const fixture of fixtures) await writeFile(fixture.config, JSON.stringify(shared));
  const prepared = await Promise.all(fixtures.map((fixture, index) => lifecycle(fixture, fixture.control, "prepare", { slug: `race ${index}` })));
  const blocks = prepared.map((result) => result.json.ports.first);
  assert.equal(new Set(blocks).size, 3, `blocks ${blocks.join(", ")} are distinct`);
});

async function envDumper(fixture) {
  const script = path.join(fixture.root, "dump-env.mjs");
  await writeFile(script, "import { writeFileSync } from 'node:fs';\nconst keys = Object.keys(process.env).filter((key) => /PORT/.test(key));\nwriteFileSync(process.argv[2], JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key]]))));\n");
  return (name) => `node ${JSON.stringify(script)} ${JSON.stringify(path.join(fixture.root, `${name}.json`))}`;
}
const readDump = async (fixture, name) => JSON.parse(await readFile(path.join(fixture.root, `${name}.json`), "utf8"));

// Break: setup or verify runs with ibni's own environment only (as before
// blocks), so a repository's test servers fall back to fixed ports; or a port
// variable ibni inherited, such as another workspace's, leaks into the run.
test("setup and verify see the block as PORT, MEXXI_PORT_<n> and the repository's mapped variables", async (t) => {
  const fixture = await createFixture(t);
  const dump = await envDumper(fixture);
  const first = await findFreePortRange(10, 23000);
  // portVariables is keyed by the checkout's folder name, here "control".
  await portsConfig(fixture, { first, last: first + 9, blockSize: 4 }, { portVariables: { control: { E2E_PORT: 1, MCP_PORT: 3 }, other: { OTHER_PORT: 2 } } });
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ setup: dump("setup"), verify: dump("verify") })}\n` }, "dump env");

  // As if another workspace's portEnv were exported in the agent's shell.
  const leaked = { PORT: "1", MEXXI_PORT_3: "1", MEXXI_PORT_9: "1", E2E_PORT: "1", MCP_PORT: "1", OTHER_PORT: "7" };
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "port env" }, [0], leaked);
  const expected = {
    PORT: String(first), MEXXI_PORT_0: String(first), MEXXI_PORT_1: String(first + 1), MEXXI_PORT_2: String(first + 2), MEXXI_PORT_3: String(first + 3),
    E2E_PORT: String(first + 1), MCP_PORT: String(first + 3),
    // Not mapped for this repository, so ibni leaves it alone.
    OTHER_PORT: "7",
  };
  assert.deepEqual(await readDump(fixture, "setup"), expected);
  const { OTHER_PORT: _other, ...portEnv } = expected;
  assert.deepEqual(prepared.json.portEnv, portEnv);
  const verified = await lifecycle(fixture, prepared.json.worktreePath, "verify", { session: prepared.json.sessionId }, [0], leaked);
  assert.equal(verified.json.passed, true);
  assert.deepEqual(await readDump(fixture, "verify"), expected);
  await rm(path.join(fixture.root, "setup.json"));
  await lifecycle(fixture, prepared.json.worktreePath, "setup", { session: prepared.json.sessionId }, [0], leaked);
  assert.deepEqual(await readDump(fixture, "setup"), expected);
});

// Break: verify starts with a block port taken and the repository's test
// server fails half-way with EADDRINUSE, or a failure is recorded for the tree.
test("verify refuses to run while a port of the workspace's block is bound, recording nothing", async (t) => {
  const fixture = await createFixture(t);
  const probe = await listen(0);
  const first = probe.address().port + 1;
  probe.close();
  await portsConfig(fixture, { first, last: first + 9, blockSize: 5 });
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "port taken" });
  const squatter = await listen(prepared.json.ports.first + 2);
  t.after(() => squatter.close());

  const refused = await verify(fixture, prepared, [2]);
  assert.match(refused.stderr, new RegExp(`port ${first + 2} of this workspace's block is already in use`));
  assert.equal(JSON.parse(await metadataFile(prepared.json.worktreePath)).verification, null);
  squatter.close();
  assert.equal((await verify(fixture, prepared)).json.passed, true);
});

// Break: a workspace from before blocks loses its port, or verify refuses it.
test("a workspace recorded with one port keeps it as a block of one", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "one port" });
  const { worktreePath, sessionId } = prepared.json;
  const gitDirectory = (await git(worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
  const metadata = JSON.parse(await metadataFile(worktreePath));
  delete metadata.ports;
  await writeFile(path.join(gitDirectory, "implementation-workspace.json"), JSON.stringify(metadata));

  const info = await lifecycle(fixture, fixture.control, "info", { session: sessionId });
  assert.deepEqual(info.json.ports, { first: metadata.port, size: 1, last: metadata.port });
  assert.deepEqual(info.json.portEnv, { PORT: String(metadata.port), MEXXI_PORT_0: String(metadata.port) });
  const next = await lifecycle(fixture, fixture.control, "prepare", { slug: "after one port" });
  assert.ok(next.json.ports.first > metadata.port || next.json.ports.last < metadata.port, "the new block leaves the old port alone");
});

// A verify command that logs when it starts and ends in each worktree and
// takes holdMs, so a test can see which runs overlapped.
async function timedVerify(fixture, holdMs) {
  const script = path.join(fixture.root, "timed-verify.mjs");
  const log = path.join(fixture.root, "runs.log");
  await writeFile(script, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, \`start \${process.cwd()} \${Date.now()}\\n\`);
setTimeout(() => appendFileSync(${JSON.stringify(log)}, \`end \${process.cwd()} \${Date.now()}\\n\`), ${holdMs});
`);
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ verify: `node ${JSON.stringify(script)}` })}\n` }, "timed verify");
  return async () => (await readFile(log, "utf8")).trim().split("\n").map((line) => {
    const [event, cwd, at] = line.split(" ");
    return { event, cwd, at: Number(at) };
  });
}

const slotsConfig = (fixture, verifySlots) => writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { verifySlots } }));
const queueDirectory = (fixture) => path.join(fixture.worktrees, ".ibni", "slots", "queue");

// Break: verify ignores workflow.verifySlots (or counts it off by one), so a
// third run starts while two hold the machine, or the wait goes unreported.
test("verify runs beyond workflow.verifySlots wait in a readable queue and report queuedMs", async (t) => {
  const fixture = await createFixture(t);
  // Long enough that the third run is queued before either of the first two
  // ends, even when the machine is busy running other suites.
  const runs = await timedVerify(fixture, 3000);
  await slotsConfig(fixture, 2);
  const prepared = [];
  for (const slug of ["slot a", "slot b", "slot c"]) prepared.push(await lifecycle(fixture, fixture.control, "prepare", { slug }));

  const pending = prepared.map((workspace) => verify(fixture, workspace));
  let queued = [];
  for (let attempt = 0; attempt < 100 && !queued.length; attempt += 1) {
    queued = (await readdir(queueDirectory(fixture)).catch(() => [])).filter((name) => name.endsWith(".json"));
    if (!queued.length) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(queued.length, 1, "the third run waits in the queue");
  const waiting = JSON.parse(await readFile(path.join(queueDirectory(fixture), queued[0]), "utf8"));
  assert.equal(waiting.kind, "verify");
  assert.ok(prepared.some((workspace) => workspace.json.sessionId === waiting.sessionId));
  const results = await Promise.all(pending);
  assert.ok(results.every((result) => result.json.passed && result.json.recorded));

  const log = await runs();
  const starts = log.filter((entry) => entry.event === "start").map((entry) => entry.at).sort((a, b) => a - b);
  const ends = log.filter((entry) => entry.event === "end").map((entry) => entry.at).sort((a, b) => a - b);
  assert.ok(starts[1] < ends[0], "two runs overlap");
  assert.ok(starts[2] >= ends[0], "the third starts only after one has ended");
  const waits = results.map((result) => result.json.queuedMs).sort((a, b) => a - b);
  assert.ok(waits[2] >= 1000, `the queued run reports its wait (${waits.join(", ")} ms)`);
  assert.equal(JSON.parse(await metadataFile(results[0].json.logPath.replace(/\.evidence\/.*$/, ""))).verification.queuedMs, results[0].json.queuedMs);
  assert.deepEqual((await readdir(queueDirectory(fixture))).filter((name) => name.endsWith(".json")), [], "the queue is empty afterwards");
});

// Break: a slot whose holder died is waited on for ever.
test("a run slot left by a process that died is taken over", { timeout: 30_000 }, async (t) => {
  const fixture = await createFixture(t);
  await slotsConfig(fixture, 1);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "stale slot" });
  const dead = spawn(process.execPath, ["-e", "0"]);
  await new Promise((resolve) => dead.once("close", resolve));
  const slot = path.join(fixture.worktrees, ".ibni", "slots", "slot-0");
  await mkdir(slot, { recursive: true });
  await writeFile(path.join(slot, "owner.json"), JSON.stringify({ hostname: os.hostname(), pid: dead.pid, token: "gone", startedAt: new Date().toISOString() }));

  const result = await verify(fixture, prepared);
  assert.equal(result.json.passed, true);
  assert.ok(result.json.queuedMs < 1000, `took the dead holder's slot at once (${result.json.queuedMs} ms)`);
});

// Break: a slot directory left without an owner (its process died between
// creating it and writing the owner) fails every run on the machine.
test("an ownerless run slot older than a minute is reclaimed", { timeout: 30_000 }, async (t) => {
  const fixture = await createFixture(t);
  await slotsConfig(fixture, 1);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "ownerless slot" });
  const slot = path.join(fixture.worktrees, ".ibni", "slots", "slot-0");
  await mkdir(slot, { recursive: true });
  const old = new Date(Date.now() - 2 * 60 * 1000);
  await utimes(slot, old, old);
  assert.equal((await verify(fixture, prepared)).json.passed, true);
});

// Break: a waiter that was killed stays in the queue for ever, so the queue
// no longer says what is waiting.
test("waiting runs drop queue entries whose process is gone", { timeout: 60_000 }, async (t) => {
  const fixture = await createFixture(t);
  await slotsConfig(fixture, 1);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "pruned queue" });
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  t.after(() => holder.kill());
  const slot = path.join(fixture.worktrees, ".ibni", "slots", "slot-0");
  await mkdir(slot, { recursive: true });
  await writeFile(path.join(slot, "owner.json"), JSON.stringify({ hostname: os.hostname(), pid: holder.pid, token: "live", startedAt: new Date().toISOString() }));
  const dead = spawn(process.execPath, ["-e", "0"]);
  await new Promise((resolve) => dead.once("close", resolve));
  const ghost = path.join(queueDirectory(fixture), `${dead.pid}-ghost.json`);
  await mkdir(queueDirectory(fixture), { recursive: true });
  await writeFile(ghost, JSON.stringify({ sessionId: "gone", kind: "verify", hostname: os.hostname(), pid: dead.pid }));

  const pending = verify(fixture, prepared);
  let entries = [];
  for (let attempt = 0; attempt < 200; attempt += 1) {
    entries = (await readdir(queueDirectory(fixture))).filter((name) => name.endsWith(".json"));
    if (entries.length === 1 && !entries.includes(path.basename(ghost))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(entries.length, 1, `only the live waiter is queued (${entries.join(", ")})`);
  assert.notEqual(entries[0], path.basename(ghost));
  holder.kill();
  assert.equal((await pending).json.passed, true, "the slot is taken once its holder is gone");
});

const scopeWorks = (await run("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", "true"], { allowedExitCodes: [0, 1, 127] }).catch(() => ({ code: 127 }))).code === 0;
const scopeSkip = scopeWorks ? false : "systemd-run --user cannot start a scope here";

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Break: systemd 259 and later expand `$` in a scope's command line, so a
// wrapper passed as `sh -c` text reads `$$` as `$` and counts itself as a
// leftover, and the verify command is pasted in before sh parses it. Older
// systemd leaves the text alone, so the scope tests below pass there anyway.
test("a scope's command line holds no $ for systemd to expand, and the command travels in the environment", async () => {
  const command = `test "$(printf %s ok)" = ok`;
  const scoped = scopedSpawn({ command, env: {}, settings: { cpuWeight: 30, memoryMax: "512M" }, kind: "verify", sessionId: "s", logPath: "/tmp/x.log" });
  assert.deepEqual(scoped.args.filter((arg) => arg.includes("$")), []);
  assert.equal(scoped.env.IBNI_COMMAND, command);
  assert.ok(existsSync(scoped.args.at(-1)), "the wrapper script ships beside scope.mjs");
});

// Break: verify runs as a plain child where a scope could start, so a server
// the command leaves behind keeps its port and the run's cost goes unmeasured.
test("verify runs in a systemd scope, stops what the command left running and records what it used", { skip: scopeSkip }, async (t) => {
  const fixture = await createFixture(t);
  const pidFile = path.join(fixture.root, "leftover.pid");
  const limits = path.join(fixture.root, "limits.txt");
  const command = `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; cat /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max /sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/cpu.weight > ${JSON.stringify(limits)}`;
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ verify: command })}\n` }, "leaves a server");
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { scope: { cpuWeight: 30, memoryMax: "512M" } } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "scoped" });

  const result = await verify(fixture, prepared);
  assert.equal(result.json.passed, true);
  const leftover = Number(await readFile(pidFile, "utf8"));
  t.after(() => { if (pidAlive(leftover)) process.kill(leftover); });
  assert.equal(pidAlive(leftover), false, "stopping the scope ended the leftover process");
  assert.match(result.json.scope.unit, /^ibni-verify-/);
  assert.deepEqual([result.json.scope.stoppedLeftovers, result.json.scope.leftoverProcesses], [true, 1]);
  assert.deepEqual((await readFile(limits, "utf8")).trim().split("\n"), [String(512 * 1024 * 1024), "30"]);
  assert.ok(result.json.resources.memoryPeakBytes > 0, "peak memory from the cgroup");
  assert.equal(typeof result.json.resources.cpuMs, "number");
  const metadata = JSON.parse(await metadataFile(prepared.json.worktreePath));
  const [attempt] = summarizeTimings(metadata).verify.history;
  assert.deepEqual([attempt.memoryPeakBytes, attempt.cpuMs], [result.json.resources.memoryPeakBytes, result.json.resources.cpuMs]);
  assert.deepEqual(metadata.verification.resources, result.json.resources);
});

// Break: a scope that held nothing at the end reports leftovers (systemd
// marks an empty scope inactive only later), or a run killed at MemoryMax
// loses its figures and reads as an outside kill.
test("a scope reports leftovers only when processes remain, and a run killed at its memory ceiling says so", { skip: scopeSkip }, async (t) => {
  const fixture = await createFixture(t);
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ verify: "true" })}\n` }, "clean verify");
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { scope: { memoryMax: "64M" } } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "clean scope" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await git(prepared.json.worktreePath, "commit", "--quiet", "--allow-empty", "-m", `again ${attempt}`);
    const clean = await verify(fixture, prepared);
    assert.deepEqual([clean.json.passed, clean.json.scope.stoppedLeftovers, clean.json.scope.leftoverProcesses], [true, false, 0]);
  }

  const hog = "node -e \"const keep = []; for (;;) keep.push(Buffer.alloc(8e6, 1))\"";
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ verify: hog })}\n` }, "memory hog");
  const hungry = await lifecycle(fixture, fixture.control, "prepare", { slug: "memory hog" });
  const killed = await verify(fixture, hungry, [1]);
  assert.equal(killed.json.passed, false);
  assert.ok(killed.json.scope.oomKills >= 1, `the scope counted the kill (${JSON.stringify(killed.json.scope)})`);
  assert.ok(killed.json.resources.memoryPeakBytes > 32 * 1024 * 1024, "the peak survived the kill");
  assert.equal(killed.json.signal, "SIGKILL", "the kernel's signal is reported as such");
});

// Break: without a usable systemd-run, verify fails instead of running the
// command as before, or hides why it ran unscoped.
test("where no scope can start, setup and verify run as plain children and say why", async (t) => {
  const fixture = await createFixture(t);
  const stubs = await mkdtemp(path.join(os.tmpdir(), "ibni-no-systemd-"));
  t.after(() => rm(stubs, { recursive: true, force: true }));
  await writeFile(path.join(stubs, "systemd-run"), "#!/bin/sh\nexit 1\n");
  await chmod(path.join(stubs, "systemd-run"), 493);
  const noScope = { PATH: `${stubs}:${ghEnv(fixture.gh).PATH}` };
  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ setup: "true" })}\n` }, "setup");

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "unscoped" }, [0], noScope);
  assert.deepEqual([prepared.json.setup.passed, prepared.json.setup.scope, prepared.json.setup.scopeReason], [true, null, "systemd-run --user could not start a scope (no user manager?)"]);
  const result = await lifecycle(fixture, prepared.json.worktreePath, "verify", { session: prepared.json.sessionId }, [0], noScope);
  assert.deepEqual([result.json.passed, result.json.scope, result.json.resources], [true, null, null]);

  // The probe passes, but this run's own scope can't start: the command runs
  // plainly, once, rather than being recorded as a failed verify.
  await writeFile(path.join(stubs, "systemd-run"), "#!/bin/sh\nfor last; do :; done\n[ \"$last\" = true ] && exit 0\necho 'Failed to start transient scope unit' >&2\nexit 1\n");
  await git(prepared.json.worktreePath, "commit", "--quiet", "--allow-empty", "-m", "scope fails");
  const fellBack = await lifecycle(fixture, prepared.json.worktreePath, "verify", { session: prepared.json.sessionId }, [0], noScope);
  assert.deepEqual([fellBack.json.passed, fellBack.json.scope, fellBack.json.scopeReason], [true, null, "systemd-run could not start this run's scope, so it ran as a plain child"]);

  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { scope: { enabled: false } } }));
  await git(prepared.json.worktreePath, "commit", "--quiet", "--allow-empty", "-m", "again");
  const disabled = await verify(fixture, prepared);
  assert.deepEqual([disabled.json.passed, disabled.json.scopeReason], [true, "workflow.scope.enabled is false"]);
});

// Break: caches are copied before setup (so an install that replaces
// node_modules drops the Vite/Vitest cache), copied over what the worktree has,
// miss .angular/cache or node_modules/.vite, or take from outside the known cache paths.
test("prepare copies the control checkout's known caches after setup, never over existing paths", async (t) => {
  const fixture = await createFixture(t);
  await commitToDefaultBranch(fixture, {
    ".gitignore": ".next/\n.angular/\n*.tsbuildinfo\n.eslintcache\nnode_modules/\nbuild/\n",
    // Like npm ci: replaces node_modules, and leaves a tsbuildinfo of its own.
    ".mexxi.json": `${JSON.stringify({ setup: "rm -rf node_modules && mkdir node_modules && echo fresh > app.tsbuildinfo" })}\n`,
  }, "caches");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  const files = {
    ".next/cache/webpack/chunk": "cached build\n",
    ".next/server/page.js": "build output, not a cache\n",
    ".angular/cache/19.0.0/vite/deps.json": "{\"ng\":true}\n",
    ".angular/other.txt": "not a cache\n",
    "app.tsbuildinfo": "control tsbuildinfo\n",
    ".eslintcache": "lint cache\n",
    "node_modules/.vite/deps/chunk.js": "vite dep\n",
    "node_modules/.vite/vitest/results.json": "{}\n",
    "node_modules/left-pad/index.js": "a dependency, not a cache\n",
    "build/cache.tsbuildinfo": "inside an ignored folder that is not a cache\n",
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(fixture.control, name)), { recursive: true });
    await writeFile(path.join(fixture.control, name), content);
  }

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "warm" });
  const { worktreePath, warmCaches } = prepared.json;
  assert.deepEqual(warmCaches.copied.sort(), [".angular/cache", ".eslintcache", ".next/cache", "node_modules/.vite"]);
  assert.ok(warmCaches.bytes > 0);
  const read = (name) => readFile(path.join(worktreePath, name), "utf8").catch(() => null);
  assert.equal(await read(".next/cache/webpack/chunk"), "cached build\n");
  assert.equal(await read(".angular/cache/19.0.0/vite/deps.json"), "{\"ng\":true}\n");
  assert.equal(await read("node_modules/.vite/deps/chunk.js"), "vite dep\n");
  assert.equal(await read("node_modules/.vite/vitest/results.json"), "{}\n", "copied after the install replaced node_modules");
  assert.equal(await read("app.tsbuildinfo"), "fresh\n", "what setup wrote stays");
  for (const name of [".next/server/page.js", ".angular/other.txt", "node_modules/left-pad/index.js", "build/cache.tsbuildinfo"]) assert.equal(await read(name), null, `${name} is not copied`);
  assert.equal((await git(worktreePath, "status", "--porcelain")).stdout, "", "the worktree stays clean");

  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { warmCaches: false } }));
  const cold = await lifecycle(fixture, fixture.control, "prepare", { slug: "cold" });
  assert.deepEqual([cold.json.warmCaches.copied, cold.json.warmCaches.reason], [[], "workflow.warmCaches is false"]);
});

// Break: a huge cache slows every prepare, a relative link in a cache comes
// out pointing into the control checkout, or a worktree with no install gets
// a node_modules holding only the Vite/Vitest cache.
test("warm caches skip what is over the limit, keep links as they are and never invent node_modules", async (t) => {
  const { copyWarmCaches } = await import("./lib/caches.mjs");
  const fixture = await createFixture(t);
  await commitToDefaultBranch(fixture, { ".gitignore": ".next/\n.angular/cache/\n.eslintcache\nnode_modules/\n" }, "ignore caches");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  await mkdir(path.join(fixture.control, ".next/cache/images"), { recursive: true });
  await writeFile(path.join(fixture.control, ".next/cache/images/big.bin"), Buffer.alloc(4096));
  await writeFile(path.join(fixture.control, ".next/cache/target.txt"), "target\n");
  await symlink("target.txt", path.join(fixture.control, ".next/cache/link"));
  await mkdir(path.join(fixture.control, ".angular/cache/babel"), { recursive: true });
  await writeFile(path.join(fixture.control, ".angular/cache/babel/entry.json"), "{}\n");
  await writeFile(path.join(fixture.control, ".eslintcache"), "lint\n");
  await mkdir(path.join(fixture.control, "node_modules/.vite/vitest"), { recursive: true });
  await writeFile(path.join(fixture.control, "node_modules/.vite/vitest/results.json"), "{}\n");
  const worktree = path.join(fixture.root, "fresh-worktree");
  await mkdir(worktree);

  const small = await copyWarmCaches(fixture.control, worktree, { limit: 1024 });
  assert.deepEqual(small.copied.sort(), [".angular/cache", ".eslintcache"]);
  assert.deepEqual(small.skipped, [{ cache: ".next/cache", reason: "larger than 0 MB" }]);
  assert.equal(await pathExists(path.join(worktree, "node_modules")), false, "no install, so no node_modules");

  await rm(path.join(worktree, ".eslintcache"));
  await rm(path.join(worktree, ".angular"), { recursive: true, force: true });
  await mkdir(path.join(worktree, "node_modules"));
  const all = await copyWarmCaches(fixture.control, worktree);
  assert.deepEqual(all.copied.sort(), [".angular/cache", ".eslintcache", ".next/cache", "node_modules/.vite"]);
  const { readlink } = await import("node:fs/promises");
  assert.equal(await readlink(path.join(worktree, ".next/cache/link")), "target.txt", "the link stays relative");
});

// Break: list or cleanup misses a folder ibni did not make (so its disk is
// never reclaimed), flags ibni's own folders, or removes anything it reports.
test("list and cleanup report folders under the worktree root that ibni did not make, and remove none", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "managed" });
  const repositoryFolder = path.dirname(prepared.json.worktreePath);
  const rawWorktree = path.join(fixture.worktrees, "by-hand", "p1");
  await mkdir(path.dirname(rawWorktree), { recursive: true });
  await git(fixture.control, "worktree", "add", "--quiet", "--detach", rawWorktree);
  const strays = [path.join(repositoryFolder, "notes"), path.join(repositoryFolder, "gone.evidence")];
  for (const stray of strays) await mkdir(stray, { recursive: true });

  const expected = [
    { path: path.join(fixture.worktrees, "by-hand"), reason: "not a repository folder ibni made" },
    { path: strays[1], reason: "an evidence directory whose worktree is gone" },
    { path: strays[0], reason: "a folder with no ibni workspace metadata" },
  ];
  const list = await lifecycle(fixture, fixture.control, "list");
  assert.deepEqual(list.json.unmanaged, expected);
  const cleanup = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  assert.deepEqual(cleanup.json.unmanaged, expected);
  for (const folder of [rawWorktree, ...strays, prepared.json.worktreePath, prepared.json.evidenceDir]) assert.ok(await pathExists(folder), `${folder} is still there`);
});

// Break: a repository whose install needs more than its root lockfile gets a
// half-installed worktree and a setup that reports success without a word.
test("setup warns when lockfiles below the root are left uninstalled because .mexxi.json names no setup", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  for (const folder of ["apps/web", "tools"]) await mkdir(path.join(fixture.seed, folder), { recursive: true });
  await commitToDefaultBranch(fixture, {
    "package-lock.json": "{}\n",
    "apps/web/package-lock.json": "{}\n",
    "tools/pnpm-lock.yaml": "lockfileVersion: 9\n",
  }, "nested lockfiles");
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "nested" }, [0], stub.env(fixture));
  assert.equal(prepared.json.setup.passed, true);
  assert.equal(prepared.json.setup.warning, "apps/web/package-lock.json, tools/pnpm-lock.yaml were not installed and may need to be; if so, set setup in .mexxi.json to the command that installs every lockfile");
  const again = await lifecycle(fixture, prepared.json.worktreePath, "setup", { session: prepared.json.sessionId }, [0], stub.env(fixture));
  assert.equal(again.json.setup.warning, prepared.json.setup.warning);

  await commitToDefaultBranch(fixture, { ".mexxi.json": `${JSON.stringify({ setup: "npm ci" })}\n` }, "full setup");
  const named = await lifecycle(fixture, fixture.control, "prepare", { slug: "named" }, [0], stub.env(fixture));
  assert.equal(named.json.setup.warning, undefined);
});

test("lifecycle steps, verify attempts and finding counts are recorded in metadata", async (t) => {
  const fixture = await createFixture(t);
  // Unscoped, so the recording below has the same shape on every machine.
  const config = JSON.parse(await readFile(fixture.config, "utf8"));
  await writeFile(fixture.config, JSON.stringify({ ...config, workflow: { scope: { enabled: false } } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "timed" });
  const { sessionId, worktreePath } = prepared.json;
  await commit(worktreePath, "feature.txt", "feature\n", "feature");
  for (const options of [{ "before-shots": "skipped" }, { verify: "fail" }, { verify: "pass" }, { review: "3", blocker: "1", minor: "2", open: "1", accepted: "2" },
    { qa: "0" }, { review: "1" }, { qa: "2", major: "1", nit: "1", open: "2" }]) {
    const recorded = await lifecycle(fixture, fixture.control, "record", { session: sessionId, ...options });
    assert.equal(recorded.json.operation, "record");
  }
  for (const options of [{}, { verify: "maybe" }, { review: "-1" }, { verify: "pass", qa: "1" }, { "before-shots": "maybe" },
    { review: "2", accepted: "3" }, { review: "2", accepted: "one" }, { qa: "2", accepted: "1" },
    // Grades that don't account for every finding, an open count above the findings, or above what acceptance left.
    { review: "3", blocker: "1", minor: "1" }, { qa: "1", nit: "2" }, { review: "2", major: "x", minor: "2" }, { qa: "1", open: "2" },
    { review: "3", accepted: "2", open: "2" }, { verify: "pass", blocker: "0" }, { "before-shots": "taken", open: "0" }]) {
    await lifecycle(fixture, fixture.control, "record", { session: sessionId, ...options }, [2]);
  }
  await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  await writeFile(path.join(worktreePath, "dirty.txt"), "dirty\n");
  await lifecycle(fixture, worktreePath, "sync", { session: sessionId }, [2]);
  await rm(path.join(worktreePath, "dirty.txt"));
  await verify(fixture, prepared);
  await lifecycle(fixture, worktreePath, "publish", { session: sessionId });

  const timings = summarizeTimings(JSON.parse(await metadataFile(worktreePath)));
  assert.deepEqual(
    timings.steps.map(({ step, outcome }) => [step, outcome]),
    [["prepare", "succeeded"], ["publish", "requires-evidence"], ["sync", "failed"], ["verify", "succeeded"], ["publish", "succeeded"]],
  );
  for (const step of timings.steps) {
    assert.equal(step.sessionId, sessionId);
    assert.ok(step.durationMs >= 0 && Date.parse(step.endedAt) >= Date.parse(step.startedAt));
  }
  assert.match(timings.steps[2].error, /uncommitted or untracked work/);
  // Two recorded by hand, one by ibni verify.
  assert.deepEqual({ ...timings.verify, history: undefined }, { attempts: 3, passed: 2, failed: 1, history: undefined });
  assert.deepEqual(timings.verify.history.map((entry) => entry.outcome), ["fail", "pass", "pass"]);
  // A review recorded without --accepted counts in rounds and findings only.
  assert.deepEqual([timings.review.rounds, timings.review.findings, timings.review.accepted], [2, 4, 2]);
  assert.deepEqual([timings.qa.rounds, timings.qa.findings], [2, 2]);
  // Each pass keeps its grade and open counts; a pass recorded without them leaves them out, not zero.
  // A review recorded on a clean worktree keeps the commit it looked at.
  const reviewed = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  assert.deepEqual(timings.review.history.map(({ at: _at, ...counts }) => counts), [
    { findings: 3, severity: { blocker: 1, major: 0, minor: 2, nit: 0 }, open: 1, accepted: 2, headSha: reviewed },
    { findings: 1, headSha: reviewed },
  ]);
  assert.deepEqual(timings.qa.history.map(({ at: _at, ...counts }) => counts), [
    { findings: 0 },
    { findings: 2, severity: { blocker: 0, major: 1, minor: 0, nit: 1 }, open: 2 },
  ]);

  await lifecycle(fixture, worktreePath, "mark-pr", { session: sessionId, url: "https://github.com/alexportelli12/example/pull/42" });
  await setGhState(fixture.gh, 42, "OPEN");
  await setGhHead(fixture.gh, 42, prepared.json.branch, (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim());
  await setGhChecks(fixture.gh, 42, [ghCheck("verify", "pass")]);
  await lifecycle(fixture, worktreePath, "ci-wait", { session: sessionId });
  const live = await lifecycle(fixture, fixture.root, "info", { session: sessionId });
  assert.equal(live.json.operation, "info");
  assert.equal(live.json.prUrl, "https://github.com/alexportelli12/example/pull/42");
});

async function metadataFile(worktreePath) {
  const gitDirectory = (await git(worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
  return readFile(path.join(gitDirectory, "implementation-workspace.json"), "utf8");
}

test("a fresh session adopts an open pull request's workspace and delivers a follow-up", async (t) => {
  const fixture = await createFixture(t);
  const sessionA = await lifecycle(fixture, fixture.control, "prepare", { slug: "adoptable" });
  const { worktreePath, branch } = sessionA.json;
  await publishAndMark(fixture, sessionA, "first\n", 7);
  const prUrl = "https://example.test/pull/7";
  const publishedSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();

  // Every failed proof leaves the metadata byte for byte and session A in charge.
  const refused = async (pattern) => {
    const before = await metadataFile(worktreePath);
    const result = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl }, [2]);
    assert.match(result.stderr, pattern);
    assert.equal(await metadataFile(worktreePath), before);
    await lifecycle(fixture, fixture.control, "info", { session: sessionA.json.sessionId });
  };
  const unknownPr = await lifecycle(fixture, fixture.control, "adopt", { pr: "https://example.test/pull/99" }, [2]);
  assert.match(unknownPr.stderr, /no retained workspace records this pull request/);
  await refused(/could not read the pull request/);
  await setGhState(fixture.gh, 7, "CLOSED");
  await setGhHead(fixture.gh, 7, branch, publishedSha);
  await refused(/pull request is closed, not open/);
  await setGhState(fixture.gh, 7, "OPEN");
  await setGhHead(fixture.gh, 7, "agent/someone-else", publishedSha);
  await refused(/head branch does not match/);
  await setGhHead(fixture.gh, 7, branch, "0".repeat(40));
  await refused(/do not all match/);
  await setGhHead(fixture.gh, 7, branch, publishedSha);
  await commit(worktreePath, "unpublished.txt", "a's work\n", "unpublished work by session A");
  await refused(/do not all match[\s\S]*local: (?!${publishedSha})/);
  await git(worktreePath, "reset", "--quiet", "--hard", publishedSha);
  await writeFile(path.join(worktreePath, "scratch.txt"), "a's edit\n");
  await refused(/uncommitted or untracked work/);
  await rm(path.join(worktreePath, "scratch.txt"));

  // Session B knows only the PR URL.
  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  const sessionB = adopted.json.sessionId;
  assert.notEqual(sessionB, sessionA.json.sessionId);
  assert.deepEqual(
    [adopted.json.worktreePath, adopted.json.branch, adopted.json.prUrl, adopted.json.headSha, adopted.json.port],
    [worktreePath, branch, prUrl, publishedSha, sessionA.json.port],
  );
  const stale = await lifecycle(fixture, fixture.control, "sync", { session: sessionA.json.sessionId }, [2]);
  assert.match(stale.stderr, /no implementation worktree for this session/);

  await commit(worktreePath, "follow-up.txt", "follow-up\n", "follow-up");
  await lifecycle(fixture, worktreePath, "verify", { session: sessionB });
  const published = await lifecycle(fixture, worktreePath, "publish", { session: sessionB });
  assert.equal(published.json.published, true);
  const followUpSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  assert.equal((await run("git", ["--git-dir", fixture.remote, "rev-parse", `refs/heads/${branch}`])).stdout.trim(), followUpSha);
  await lifecycle(fixture, worktreePath, "mark-pr", { session: sessionB, url: prUrl });

  const metadata = JSON.parse(await metadataFile(worktreePath));
  assert.deepEqual(metadata.adoptions.map(({ previousSessionId, sessionId }) => [previousSessionId, sessionId]), [[sessionA.json.sessionId, sessionB]]);
  assert.deepEqual(metadata.steps.filter((step) => step.step === "adopt").map((step) => step.sessionId), [sessionB]);
});

const runLog = async (fixture) => (await readFile(path.join(fixture.worktrees, ".ibni", "runs.jsonl"), "utf8").catch(() => ""))
  .split("\n").filter(Boolean).map((line) => JSON.parse(line));

// A command that exits 1 still prints its JSON; lifecycle parses only exit 0.
async function lifecycleJson(fixture, cwd, operation, options, allowedExitCodes = [0, 1], extraEnv = {}) {
  const result = await lifecycle(fixture, cwd, operation, options, allowedExitCodes, extraEnv);
  return { ...result, json: JSON.parse(result.stdout) };
}

async function setGhChecks(stubDirectory, prNumber, checks) {
  await writeFile(path.join(stubDirectory, `${prNumber}.checks`), JSON.stringify(checks));
}

const ghCheck = (name, bucket, link = `https://github.com/acme/widgets/runs/${name}`) => ({ name, state: bucket.toUpperCase(), bucket, link, workflow: "ci" });

test("ci-wait reports green, each failure with its redacted log tail, no checks and a stale head, and stats counts the failed rounds", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "ci wait" });
  const { sessionId, worktreePath, branch } = prepared.json;
  await publishAndMark(fixture, prepared, "feature\n", 7);
  const publishedSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 7, "OPEN");
  await setGhHead(fixture.gh, 7, branch, publishedSha);

  // Catches: a repository with no CI configuration read as green, or kept
  // waiting although nothing will ever report.
  const none = await lifecycle(fixture, fixture.control, "ci-wait", { session: sessionId, "timeout-minutes": "0.005" });
  assert.deepEqual([none.json.state, none.json.failed, none.json.ciConfig, none.json.nextAction, none.json.prUrl, none.json.headSha],
    ["none", [], [], undefined, "https://example.test/pull/7", publishedSha]);
  assert.deepEqual((await runLog(fixture)).map(({ outcome }) => outcome), ["no-ci"]);

  // Catches: configured CI whose checks have not registered yet read as
  // having no CI, so the run says done before CI ran.
  await mkdir(path.join(worktreePath, ".github", "workflows"), { recursive: true });
  await commit(worktreePath, ".github/workflows/ci.yml", "on: pull_request\n", "add CI");
  await recordEvidence(fixture, prepared);
  assert.equal((await lifecycle(fixture, worktreePath, "publish", { session: sessionId })).json.published, true);
  await setGhHead(fixture.gh, 7, branch, (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim());
  const unregistered = await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId, "timeout-minutes": "0.005" }, [1]);
  assert.deepEqual([unregistered.json.state, unregistered.json.total, unregistered.json.ciConfig], ["pending", 0, [".github/workflows/ci.yml"]]);
  assert.match(unregistered.json.nextAction, /No checks registered .*\.github\/workflows\/ci\.yml.*report CI as pending/);

  // Catches: a failed Actions job reported without its log, an unredacted
  // secret in the tail, or an external status given a log it does not have.
  const log = Array.from({ length: 100 }, (_, index) => `line ${index}`).concat(["token ghp_abcdefghijklmnopqrstuvwxyz0123"]).join("\n");
  await writeFile(path.join(fixture.gh, "job-22.log"), log);
  await setGhChecks(fixture.gh, 7, [
    ghCheck("lint", "pass"),
    ghCheck("test", "fail", "https://github.com/acme/widgets/actions/runs/11/job/22"),
    ghCheck("vercel", "fail", "https://vercel.example/deploy/1"),
  ]);
  const failed = await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId }, [1]);
  assert.equal(failed.json.state, "failed");
  assert.deepEqual(failed.json.failed.map(({ name, url }) => [name, url]), [["test", "https://github.com/acme/widgets/actions/runs/11/job/22"], ["vercel", "https://vercel.example/deploy/1"]]);
  const tail = failed.json.failed[0].logTail.split("\n");
  assert.deepEqual([tail.length, tail[0], tail.at(-1)], [60, "line 41", "token [REDACTED]"]);
  assert.equal(failed.json.failed[1].logTail, null);
  assert.match(failed.json.nextAction, /three rounds/);

  // Catches: a cancelled or still-running check counted as green.
  await setGhChecks(fixture.gh, 7, [ghCheck("lint", "pass"), ghCheck("deploy", "cancel")]);
  assert.equal((await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId }, [1])).json.state, "cancelled");
  await setGhChecks(fixture.gh, 7, [ghCheck("lint", "pass"), ghCheck("slow", "pending")]);
  assert.equal((await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId, "timeout-minutes": "0.005" }, [1])).json.state, "pending");

  await setGhChecks(fixture.gh, 7, [ghCheck("lint", "pass"), ghCheck("docs", "skipping")]);
  const green = await lifecycle(fixture, fixture.control, "ci-wait", { session: sessionId });
  assert.deepEqual([green.json.state, green.json.failed, green.json.nextAction], ["green", [], undefined]);

  // Catches: waiting on CI for a commit other than the one the session has.
  await commit(worktreePath, "unpublished.txt", "fix\n", "an unpublished fix");
  const stale = await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId }, [1]);
  assert.equal(stale.json.state, "stale");
  assert.match(stale.json.nextAction, /ibni publish/);

  const timings = summarizeTimings(JSON.parse(await metadataFile(worktreePath)));
  assert.deepEqual({ ...timings.ci, history: undefined }, { waits: 7, rounds: 1, state: "stale", history: undefined });
  assert.deepEqual(timings.steps.filter((step) => step.step === "ci-wait").map((step) => step.outcome),
    ["ci-none", "ci-pending", "ci-failed", "ci-cancelled", "ci-pending", "succeeded", "ci-stale"]);
  await lifecycle(fixture, fixture.control, "ci-wait", { session: sessionId, "timeout-minutes": "0" }, [2]);
});

test("ci-wait on GitLab reads the merge request's head pipeline jobs and the failed job's trace", async (t) => {
  const fixture = await createFixture(t);
  await useForgeRemote(fixture, "git@gitlab.com:group/widgets.git");
  const glab = await glabStub(t);
  const env = glab.env(fixture);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "gitlab ci" }, [0], env);
  const { sessionId, worktreePath, branch } = prepared.json;
  await commit(worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  await lifecycle(fixture, worktreePath, "publish", { session: sessionId }, [0], env);
  const sha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  const mrUrl = "https://gitlab.com/group/widgets/-/merge_requests/3";
  await lifecycle(fixture, worktreePath, "mark-pr", { session: sessionId, url: mrUrl }, [0], env);
  const job = (id, name, status, extra = {}) => ({ id, name, status, stage: "test", web_url: `https://gitlab.com/group/widgets/-/jobs/${id}`, ...extra });
  await glab.update({
    mergeRequests: { "group/widgets!3": { iid: 3, state: "opened", source_branch: branch, sha, target_branch: "trunk", head_pipeline: { id: 90 } } },
    jobs: { 90: [job(1, "lint", "success"), job(2, "unit", "failed"), job(3, "flaky", "failed", { allow_failure: true })] },
    traces: { 2: "setup\nassertion failed" },
  });
  // Catches: a job allowed to fail failing the round, or the trace not fetched.
  const failed = await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId }, [1], env);
  assert.equal(failed.json.state, "failed");
  assert.deepEqual(failed.json.failed, [{ name: "unit", url: "https://gitlab.com/group/widgets/-/jobs/2", logTail: "setup\nassertion failed" }]);
  await glab.update({ jobs: { 90: [job(1, "lint", "success"), job(4, "manual deploy", "manual")] } });
  assert.equal((await lifecycle(fixture, fixture.control, "ci-wait", { session: sessionId }, [0], env)).json.state, "green");
});

test("a stacked pull request is retargeted at the default branch only once its lower PR merged and the merge is pushed", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "upper" });
  const { sessionId, worktreePath, branch } = prepared.json;
  await publishAndMark(fixture, prepared, "upper\n", 8);
  const publishedSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 8, "OPEN");
  await setGhHead(fixture.gh, 8, branch, publishedSha);
  await writeFile(path.join(fixture.gh, "8.base"), "agent/lower");
  // The lower branch is still on the remote and its PR open: nothing moves.
  await git(fixture.seed, "push", "--quiet", "origin", "trunk:refs/heads/agent/lower");
  const calls = async () => (await readFile(path.join(fixture.gh, "calls"), "utf8")).split("\n");
  const open = await lifecycle(fixture, worktreePath, "sync", { session: sessionId });
  assert.deepEqual([open.json.stack.retargeted, open.json.stack.base], [false, "agent/lower"]);
  assert.ok(!(await calls()).some((call) => call.startsWith("pr edit")));

  // Catches: retargeting before the merged base is in the pushed branch, or a
  // rebase or force push instead of a merge.
  await writeFile(path.join(fixture.gh, "merged-agent_lower.json"), JSON.stringify([{ url: "https://example.test/pull/5" }]));
  await advanceRemote(fixture, "lower.txt");
  const synced = await lifecycle(fixture, worktreePath, "sync", { session: sessionId });
  assert.equal(synced.json.strategy, "merge");
  assert.equal(synced.json.stack.retargeted, false);
  assert.match(synced.json.stack.nextAction, /ibni publish/);
  assert.ok(!(await calls()).some((call) => call.startsWith("pr edit")));
  await recordEvidence(fixture, prepared);
  const published = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(published.json.published, true);
  assert.deepEqual([published.json.stack.retargeted, published.json.stack.to], [true, "trunk"]);
  assert.ok((await calls()).includes("pr edit https://example.test/pull/8 --base trunk"));
  await git(worktreePath, "merge-base", "--is-ancestor", publishedSha, "HEAD");

  // A base branch that is gone counts as merged too.
  await git(fixture.seed, "push", "--quiet", "origin", "--delete", "agent/lower");
  await rm(path.join(fixture.gh, "merged-agent_lower.json"));
  const gone = await lifecycle(fixture, worktreePath, "sync", { session: sessionId });
  assert.deepEqual([gone.json.stack.retargeted, gone.json.stack.reason], [true, "agent/lower is gone"]);
  // Not stacked: no stack field at all.
  await writeFile(path.join(fixture.gh, "8.base"), "trunk");
  assert.equal((await lifecycle(fixture, worktreePath, "sync", { session: sessionId })).json.stack, undefined);
});

test("adopt hands a follow-up session the PR, its checks and how to read review comments, and takes nothing over for a merged PR", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "follow up" });
  const { worktreePath, branch } = prepared.json;
  await publishAndMark(fixture, prepared, "feature\n", 9);
  const prUrl = "https://example.test/pull/9";
  const headSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 9, "OPEN");
  await setGhHead(fixture.gh, 9, branch, headSha);
  await setGhChecks(fixture.gh, 9, [ghCheck("lint", "pass"), ghCheck("test", "fail")]);
  await writeFile(path.join(fixture.gh, "9.discussion"), JSON.stringify({ comments: [{}, {}], reviews: [{}] }));

  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  assert.deepEqual(adopted.json.pr, { state: "OPEN", baseBranch: "trunk", headSha, url: prUrl });
  assert.deepEqual(adopted.json.checks, {
    state: "failed", total: 2, counts: { pass: 1, fail: 1, pending: 0, skipping: 0, cancel: 0 },
    failed: [{ name: "test", url: "https://github.com/acme/widgets/runs/test" }],
  });
  assert.deepEqual([adopted.json.reviewComments.comments, adopted.json.reviewComments.reviews], [2, 1]);
  assert.match(adopted.json.reviewComments.nextAction, /gh pr view https:\/\/example\.test\/pull\/9 --comments/);

  // Catches: adopt taking over a merged PR's worktree for code changes, or
  // refusing it over a dirty tree it would never touch.
  await setGhState(fixture.gh, 9, "MERGED");
  await writeFile(path.join(worktreePath, "scratch.txt"), "left behind\n");
  const before = await metadataFile(worktreePath);
  const merged = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  assert.deepEqual([merged.json.merged, merged.json.adopted, merged.json.sessionId, merged.json.pr.state], [true, false, undefined, "MERGED"]);
  assert.match(merged.json.nextAction, new RegExp(`post-merge steps .* from ${fixture.control.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, after updating it to the latest trunk`));
  assert.equal(await metadataFile(worktreePath), before);

  // A merged PR whose workspace is gone is still reported, from its URL.
  const github = "https://github.com/acme/widgets/pull/9";
  await writeFile(path.join(fixture.gh, "9.head"), `${branch} ${headSha}\n`);
  const cleaned = await lifecycle(fixture, fixture.control, "adopt", { pr: github });
  assert.deepEqual([cleaned.json.merged, cleaned.json.worktreePath], [true, null]);
});

async function gitStub(t) {
  const stubDirectory = await mkdtemp(path.join(os.tmpdir(), "ibni-git-stub-"));
  t.after(() => rm(stubDirectory, { recursive: true, force: true }));
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await writeFile(path.join(stubDirectory, "git"), `#!/bin/sh
if [ "$1" = "push" ]; then
  echo attempt >> "${stubDirectory}/pushes"
  if [ -f "${stubDirectory}/fail" ]; then
    status="$(cat "${stubDirectory}/fail")"
    rm -f "${stubDirectory}/fail"
    echo "error: RPC failed; HTTP $status curl 22 The requested URL returned error: $status" >&2
    echo "fatal: the remote end hung up unexpectedly" >&2
    exit 128
  fi
fi
exec "${realGit}" "$@"
`, "utf8");
  await chmod(path.join(stubDirectory, "git"), 493);
  return stubDirectory;
}

test("publish retries a push once after an HTTP 5xx and never after other failures", async (t) => {
  const fixture = await createFixture(t);
  const stub = await gitStub(t);
  const env = { PATH: `${stub}:${ghEnv(fixture.gh).PATH}` };
  const pushes = async () => (await readFile(path.join(stub, "pushes"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;

  const forbidden = await lifecycle(fixture, fixture.control, "prepare", { slug: "push forbidden" });
  await commit(forbidden.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, forbidden);
  await writeFile(path.join(stub, "fail"), "403");
  const refused = await lifecycle(fixture, forbidden.json.worktreePath, "publish", { session: forbidden.json.sessionId }, [2], env);
  assert.match(refused.stderr, /HTTP 403/);
  assert.equal(await pushes(), 1);

  // Only git's stderr decides a retry: the failed command's line names the branch.
  await rm(path.join(stub, "pushes"));
  const misleading = await lifecycle(fixture, fixture.control, "prepare", { slug: "http500 fix" });
  assert.match(misleading.json.branch, /http500-fix/);
  await commit(misleading.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, misleading);
  await writeFile(path.join(stub, "fail"), "403");
  await lifecycle(fixture, misleading.json.worktreePath, "publish", { session: misleading.json.sessionId }, [2], env);
  assert.equal(await pushes(), 1);

  await rm(path.join(stub, "pushes"));
  const flaky = await lifecycle(fixture, fixture.control, "prepare", { slug: "push flaky" });
  await commit(flaky.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, flaky);
  await writeFile(path.join(stub, "fail"), "502");
  const published = await lifecycle(fixture, flaky.json.worktreePath, "publish", { session: flaky.json.sessionId }, [0], env);
  assert.equal(published.json.published, true);
  assert.equal(await pushes(), 2);
});

test("publish works with git before 2.46, which has no ls-remote --branches", async (t) => {
  const fixture = await createFixture(t);
  const stubDirectory = await mkdtemp(path.join(os.tmpdir(), "ibni-old-git-"));
  t.after(() => rm(stubDirectory, { recursive: true, force: true }));
  const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
  await writeFile(path.join(stubDirectory, "git"), `#!/bin/sh
if [ "$1" = "ls-remote" ] && [ "$2" = "--branches" ]; then
  echo "error: unknown option \\\`branches'" >&2
  exit 129
fi
exec "${realGit}" "$@"
`, "utf8");
  await chmod(path.join(stubDirectory, "git"), 493);
  const env = { PATH: `${stubDirectory}:${ghEnv(fixture.gh).PATH}` };

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "old git" });
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  const published = await lifecycle(fixture, prepared.json.worktreePath, "publish", { session: prepared.json.sessionId }, [0], env);
  assert.equal(published.json.published, true);
});

async function commitRepositorySettings(fixture, content, message = "set .mexxi.json") {
  await git(fixture.seed, "pull", "--quiet", "origin", "trunk");
  const sha = await commit(fixture.seed, ".mexxi.json", content, message);
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
  return sha;
}

async function optInToBaselineReuse(fixture, ciCheck = "verify") {
  return commitRepositorySettings(fixture, `${JSON.stringify({ ciCheck })}\n`, "name the CI check");
}

async function setCheckRuns(fixture, runs) {
  await writeFile(path.join(fixture.gh, "check-runs.json"), JSON.stringify({ check_runs: runs }));
}

const checkRun = (sha, overrides = {}) => ({
  id: 11,
  name: "verify",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  html_url: "https://github.com/alexportelli12/example/actions/runs/11/job/1",
  completed_at: "2026-10-21T10:00:00Z",
  ...overrides,
});

test("prepare cites a green CI run of the exact base commit so the local baseline can be skipped", async (t) => {
  const fixture = await createFixture(t);
  const sha = await optInToBaselineReuse(fixture);
  await setCheckRuns(fixture, [checkRun(sha)]);

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "proven" });
  assert.equal(prepared.json.baseSha, sha);
  const expected = {
    reused: true,
    check: "verify",
    sha,
    url: "https://github.com/alexportelli12/example/actions/runs/11/job/1",
    runId: 11,
    completedAt: "2026-10-21T10:00:00Z",
  };
  assert.deepEqual(prepared.json.baseline, expected);
  assert.deepEqual(JSON.parse(await metadataFile(prepared.json.worktreePath)).baseline, expected);
});

test("prepare runs the baseline when the CI run cannot be proven for the exact base commit", async (t) => {
  const fixture = await createFixture(t);
  const plain = await lifecycle(fixture, fixture.control, "prepare", { slug: "no opt in" });
  assert.equal(plain.json.baseline.reused, false);
  assert.match(plain.json.baseline.reason, /not committed/);

  const sha = await optInToBaselineReuse(fixture);
  const cases = {
    "gh failing": [null, /unavailable/],
    "a different commit": [[checkRun("0".repeat(40))], /no verify run/],
    "a pending run": [[checkRun(sha, { status: "in_progress", conclusion: null })], /in_progress/],
    "a failed run": [[checkRun(sha, { conclusion: "failure" })], /failure/],
    "a skipped run": [[checkRun(sha, { conclusion: "skipped" })], /skipped/],
    "another check": [[checkRun(sha, { name: "lint" })], /no verify run/],
    "a later failed rerun": [[checkRun(sha), checkRun(sha, { id: 12, conclusion: "failure" })], /failure/],
  };
  for (const [name, [runs, reason]] of Object.entries(cases)) {
    await rm(path.join(fixture.gh, "check-runs.json"), { force: true });
    if (runs) await setCheckRuns(fixture, runs);
    const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: name });
    assert.equal(prepared.json.baseline.reused, false, name);
    assert.match(prepared.json.baseline.reason, reason, name);
    assert.equal(prepared.json.baseline.url, undefined, name);
  }
});

test("prepare reports npm run verify as the verify command unless .mexxi.json names one", async (t) => {
  const fixture = await createFixture(t);
  const plain = await lifecycle(fixture, fixture.control, "prepare", { slug: "default verify" });
  assert.equal(plain.json.verifyCommand, "npm run verify");

  await optInToBaselineReuse(fixture);
  const checkOnly = await lifecycle(fixture, fixture.control, "prepare", { slug: "check only" });
  assert.equal(checkOnly.json.verifyCommand, "npm run verify");

  await commitRepositorySettings(fixture, `${JSON.stringify({ verify: "  make check ", ciCheck: "verify" })}\n`);
  const named = await lifecycle(fixture, fixture.control, "prepare", { slug: "named verify" });
  assert.equal(named.json.verifyCommand, "make check");
  assert.equal(JSON.parse(await metadataFile(named.json.worktreePath)).verifyCommand, "make check");
  const info = await lifecycle(fixture, fixture.control, "info", { session: named.json.sessionId });
  assert.equal(info.json.verifyCommand, "make check");
  const earlier = await lifecycle(fixture, fixture.control, "info", { session: plain.json.sessionId });
  assert.equal(earlier.json.verifyCommand, "npm run verify");
});

test("prepare refuses a .mexxi.json whose verify command it cannot trust", async (t) => {
  const fixture = await createFixture(t);
  const cases = {
    "an empty verify": [`${JSON.stringify({ verify: " " })}\n`, /verify that is not a non-empty command string/],
    "a non-string verify": [`${JSON.stringify({ verify: ["make", "check"] })}\n`, /verify that is not a non-empty command string/],
    "invalid JSON": ["{ verify: make check }\n", /not a JSON object/],
    "a JSON array": ["[]\n", /not a JSON object/],
  };
  for (const [name, [content, message]] of Object.entries(cases)) {
    await commitRepositorySettings(fixture, content, name);
    const refused = await lifecycle(fixture, fixture.control, "prepare", { slug: name }, [2]);
    assert.match(refused.stderr, message, name);
  }
  const list = await lifecycle(fixture, fixture.control, "list");
  assert.equal(list.json.workspaces.length, 0);
});

test("info passes on review.tool, so the reviewer knows whether to run OCR", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, review: { tool: "none" } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "review tool" });
  const info = await lifecycle(fixture, fixture.control, "info", { session: prepared.json.sessionId });
  assert.equal(info.json.reviewTool, "none");
});

// A glab stand-in for `glab api`: answers merge requests, commit statuses,
// pipeline jobs and traces from a JSON state file, and logs each call's host and
// endpoint. Any other glab command fails, so a test proves ibni used the API.
async function glabStub(t, state = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mexxi-glab-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "state.json");
  await writeFile(file, JSON.stringify({ mergeRequests: {}, statuses: [], calls: [], ...state }));
  await writeFile(path.join(directory, "glab"), `#!${process.execPath}
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"));
const args = process.argv.slice(2);
const save = () => fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(state));
const fail = (message) => { console.error("glab stub: " + message); process.exit(1); };
if (args[0] !== "api") fail("unexpected " + args.join(" "));
const hostname = args[args.indexOf("--hostname") + 1];
const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
const fields = {};
args.forEach((arg, index) => { if (args[index - 1] === "-f") { const at = arg.indexOf("="); fields[arg.slice(0, at)] = arg.slice(at + 1); } });
const endpoint = args.find((arg, index) => index > 0 && !arg.startsWith("-") && !["--hostname", "--method", "-f"].includes(args[index - 1]));
const [route, query = ""] = endpoint.split("?");
const params = new URLSearchParams(query);
state.calls.push({ hostname, method, route, query, fields });
save();
let match;
if ((match = route.match(/^projects\\/([^/]+)\\/merge_requests\\/(\\d+)$/))) {
  const request = state.mergeRequests[decodeURIComponent(match[1]) + "!" + match[2]];
  if (!request) fail("no merge request " + route);
  console.log(JSON.stringify(request));
} else if (/^projects\\/[^/]+\\/repository\\/commits\\/[0-9a-f]+\\/statuses$/.test(route)) {
  if (state.statuses === null) fail("statuses unavailable");
  console.log(JSON.stringify(state.statuses));
} else if ((match = route.match(/^projects\\/[^/]+\\/pipelines\\/(\\d+)\\/jobs$/))) {
  console.log(JSON.stringify((state.jobs ?? {})[match[1]] ?? []));
} else if ((match = route.match(/^projects\\/[^/]+\\/jobs\\/(\\d+)\\/trace$/))) {
  const trace = (state.traces ?? {})[match[1]];
  if (trace === undefined) fail("no trace " + route);
  process.stdout.write(trace);
} else fail("unexpected endpoint " + endpoint);
`);
  await chmod(path.join(directory, "glab"), 493);
  return {
    env: (fixture) => ({ PATH: `${directory}:${ghEnv(fixture.gh).PATH}` }),
    read: async () => JSON.parse(await readFile(file, "utf8")),
    update: async (change) => writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), ...change })),
  };
}

const glabStatus = (sha, overrides = {}) => ({
  id: 31, sha, name: "verify", status: "success",
  target_url: "https://gitlab.com/group/sub/widgets/-/jobs/31", finished_at: "2026-10-21T10:00:00Z",
  ...overrides,
});

test("a gitlab.com remote with nested groups takes baseline, media, adopt and cleanup through glab", async (t) => {
  const fixture = await createFixture(t);
  await useForgeRemote(fixture, "git@gitlab.com:group/sub/widgets.git");
  const project = "group/sub/widgets";
  const sha = await optInToBaselineReuse(fixture);
  const glab = await glabStub(t, { statuses: [glabStatus(sha)] });
  const env = glab.env(fixture);

  // Baseline reuse reads the commit's statuses, and only a success on exactly baseSha counts.
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "gitlab" }, [0], env);
  assert.equal(prepared.json.forge, "gitlab");
  assert.equal(prepared.json.forgeReason, null);
  assert.deepEqual(prepared.json.baseline, {
    reused: true, check: "verify", sha, url: "https://gitlab.com/group/sub/widgets/-/jobs/31", runId: 31, completedAt: "2026-10-21T10:00:00Z",
  });
  for (const [index, [statuses, reason]] of [
    [[glabStatus(sha, { status: "running" })], /verify on .* is running/],
    [[glabStatus(sha), glabStatus(sha, { id: 32, status: "failed" })], /is failure/],
    [[glabStatus("0".repeat(40))], /no verify run/],
    [null, /unavailable/],
  ].entries()) {
    await glab.update({ statuses });
    const unproven = await lifecycle(fixture, fixture.control, "prepare", { slug: `unproven ${index}` }, [0], env);
    assert.equal(unproven.json.baseline.reused, false);
    assert.match(unproven.json.baseline.reason, reason);
  }
  const statusCall = (await glab.read()).calls.find((call) => call.route.endsWith("/statuses"));
  assert.deepEqual([statusCall.hostname, statusCall.route, new URLSearchParams(statusCall.query).get("name")],
    ["gitlab.com", `projects/${encodeURIComponent(project)}/repository/commits/${sha}/statuses`, "verify"]);

  const { sessionId, worktreePath, evidenceDir, branch } = prepared.json;
  assert.equal((await lifecycle(fixture, fixture.control, "info", { session: sessionId }, [0], env)).json.forge, "gitlab");
  await writeFile(path.join(evidenceDir, "after home.png"), "png");
  const media = await lifecycle(fixture, worktreePath, "publish-media", { session: sessionId }, [0], env);
  assert.equal(media.json.files[0].url, `https://gitlab.com/${project}/-/raw/${media.json.commit}/agent/gitlab/after%20home.png`);

  assert.ok((await glab.read()).calls.every((call) => call.hostname === "gitlab.com" && (call.route.startsWith(`projects/${encodeURIComponent(project)}/`))));

  // adopt reads the merge request named by the URL mark-pr recorded.
  await commit(worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  const publishedSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  const mrUrl = `https://gitlab.com/${project}/-/merge_requests/7`;
  await lifecycle(fixture, worktreePath, "mark-pr", { session: sessionId, url: mrUrl });
  const mergeRequests = { [`${project}!7`]: { iid: 7, state: "opened", source_branch: branch, sha: publishedSha, merge_commit_sha: null, squash_commit_sha: null } };
  await glab.update({ mergeRequests });
  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: mrUrl }, [0], env);
  assert.equal(adopted.json.headSha, publishedSha);

  // An open merge request is kept; a merged one whose squash commit reached trunk is removed.
  const kept = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "true" }, [0], env);
  assert.match(kept.json.results.find((row) => row.worktreePath === worktreePath).reason, /pull request is open/);
  await pretendMerged(fixture, prepared);
  const trunk = (await git(fixture.control, "rev-parse", "HEAD")).stdout.trim();
  await glab.update({ mergeRequests: { [`${project}!7`]: { ...mergeRequests[`${project}!7`], state: "merged", squash_commit_sha: trunk } } });
  const removed = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" }, [0], env);
  assert.equal(removed.json.results.find((row) => row.worktreePath === worktreePath).decision, "remove");
  assert.equal(await pathExists(worktreePath), false);
  const state = await glab.read();
  assert.ok(state.calls.some((call) => call.route === `projects/${encodeURIComponent(project)}/merge_requests/7`));
});

test("a self-hosted remote has no forge until forge.hosts or the repository's .mexxi.json names one", async (t) => {
  const fixture = await createFixture(t);
  await useForgeRemote(fixture, "https://git.example.com/team/widgets.git");
  const glab = await glabStub(t);
  const env = glab.env(fixture);

  const unknown = await lifecycle(fixture, fixture.control, "prepare", { slug: "self hosted" }, [0], env);
  assert.equal(unknown.json.forge, null);
  assert.match(unknown.json.forgeReason, /git\.example\.com, which is not a known forge; map it in forge\.hosts/);
  // No forge CLI is guessed for an unknown host.
  assert.deepEqual((await glab.read()).calls, []);

  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, forge: { hosts: { "git.example.com": "gitlab" } } }));
  const info = await lifecycle(fixture, fixture.control, "info", { session: unknown.json.sessionId }, [0], env);
  assert.deepEqual([info.json.forge, info.json.forgeReason], ["gitlab", null]);
  await writeFile(path.join(unknown.json.evidenceDir, "shot.png"), "png");
  const media = await lifecycle(fixture, fixture.control, "publish-media", { session: unknown.json.sessionId }, [0], env);
  assert.match(media.json.files[0].url, /^https:\/\/git\.example\.com\/team\/widgets\/-\/raw\/[0-9a-f]{40}\/agent\/self-hosted\/shot\.png$/);

  // The repository's committed choice wins over forge.hosts; an unknown name is refused.
  for (const [forge, expected] of [["github", "github"], ["bitbucket", null]]) {
    await git(fixture.seed, "pull", "--quiet", "origin", "trunk");
    await commit(fixture.seed, ".mexxi.json", `${JSON.stringify({ forge })}\n`, `forge ${forge}`);
    await git(fixture.seed, "push", "--quiet", "origin", "trunk");
    const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: `committed ${forge}` }, [0], env);
    assert.equal(prepared.json.forge, expected);
    if (!expected) assert.match(prepared.json.forgeReason, /names forge "bitbucket"; use one of github, gitlab/);
  }
});

test("remote URLs parse to host, namespace and repository; GitHub owners are never nested", async () => {
  const { parseRemoteUrl } = await import("./lib/forge.mjs");
  const cases = {
    "https://github.com/acme/widgets.git": { host: "github.com", namespace: "acme", repo: "widgets", ssh: false },
    // An http(s) port is part of the web host; an SSH port is transport only.
    "https://user:token@GitLab.example.com:8443/group/sub/widgets/": { host: "gitlab.example.com:8443", namespace: "group/sub", repo: "widgets", ssh: false },
    "ssh://git@git.example.com:2222/team/widgets.git": { host: "git.example.com", namespace: "team", repo: "widgets", ssh: true },
    "git@gitlab.com:group/sub/deeper/widgets.git": { host: "gitlab.com", namespace: "group/sub/deeper", repo: "widgets", ssh: true },
    "/srv/git/widgets.git": null,
    "../remote.git": null,
    "file:///srv/git/widgets.git": null,
    "https://github.com/widgets": null,
    // Never handed to ssh -G as an option.
    "git@-oProxyCommand=x:o/r": null,
    "ssh://-oProxyCommand=x/o/r": null,
  };
  for (const [url, expected] of Object.entries(cases)) assert.deepEqual(parseRemoteUrl(url), expected, url);
});

// An ssh stand-in for `ssh -G`: prints the hostname ssh config would resolve
// for each alias in the map, and the alias itself otherwise, as ssh does.
async function sshStub(t, aliases) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "mexxi-ssh-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "ssh"), `#!${process.execPath}
const [flag, alias] = process.argv.slice(2);
if (flag !== "-G") process.exit(255);
console.log("user git\\nhostname " + (${JSON.stringify(aliases)}[alias] ?? alias) + "\\nport 22");
`);
  await chmod(path.join(directory, "ssh"), 493);
  return directory;
}

test("SSH aliases and ssh.github.com behave as github.com, and an unresolved alias still reads its pull request", async (t) => {
  const fixture = await createFixture(t);
  const ssh = await sshStub(t, { "github-work": "github.com" });
  const env = { PATH: `${ssh}:${ghEnv(fixture.gh).PATH}` };
  await useForgeRemote(fixture, "git@github-work:acme/widgets.git");
  const sha = await optInToBaselineReuse(fixture);
  await setCheckRuns(fixture, [checkRun(sha)]);
  const aliased = await lifecycle(fixture, fixture.control, "prepare", { slug: "alias" }, [0], env);
  assert.equal(aliased.json.forge, "github");
  assert.equal(aliased.json.baseline.reused, true);
  await writeFile(path.join(aliased.json.evidenceDir, "shot.png"), "png");
  const media = await lifecycle(fixture, fixture.control, "publish-media", { session: aliased.json.sessionId }, [0], env);
  assert.match(media.json.files[0].url, /^https:\/\/github\.com\/acme\/widgets\/blob\/[0-9a-f]{40}\/agent\/alias\/shot\.png\?raw=true$/);

  await useForgeRemote(fixture, "ssh://git@ssh.github.com:443/acme/widgets.git");
  assert.equal((await lifecycle(fixture, fixture.control, "info", { session: aliased.json.sessionId }, [0], env)).json.forge, "github");

  // An alias ssh config does not resolve names no forge, but the recorded
  // github.com pull request URL still decides cleanup and adopt.
  await useForgeRemote(fixture, "git@unmapped-alias:acme/widgets.git");
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "unresolved" }, [0], env);
  assert.equal(prepared.json.forge, null);
  assert.match(prepared.json.forgeReason, /unmapped-alias, which is not a known forge/);
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  await recordEvidence(fixture, prepared);
  await lifecycle(fixture, prepared.json.worktreePath, "publish", { session: prepared.json.sessionId });
  const prUrl = "https://github.com/acme/widgets/pull/8";
  await lifecycle(fixture, prepared.json.worktreePath, "mark-pr", { session: prepared.json.sessionId, url: prUrl });
  const head = (await git(prepared.json.worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 8, "OPEN");
  await setGhHead(fixture.gh, 8, prepared.json.branch, head);
  assert.equal((await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl }, [0], env)).json.headSha, head);
  await pretendMerged(fixture, prepared);
  await rm(path.join(fixture.gh, "8.head"));
  await setGhState(fixture.gh, 8, "MERGED");
  const cleaned = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" }, [0], env);
  assert.equal(cleaned.json.results.find((row) => row.worktreePath === prepared.json.worktreePath).decision, "remove");
});

// Stubs for the package managers setup runs. Each logs its arguments and
// working directory to calls.log and exits with the code in <tool>.exit (0 if
// none); any npm command but ci goes to the real npm, so npm run verify works.
async function packageManagerStub(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ibni-package-manager-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const realNpm = (await run("sh", ["-c", "command -v npm"])).stdout.trim();
  for (const tool of ["npm", "pnpm"]) {
    await writeFile(path.join(directory, tool), `#!/bin/sh
if [ "${tool}" = "npm" ] && [ "$1" != "ci" ]; then exec "${realNpm}" "$@"; fi
echo "${tool} $* in $(pwd)" >> "${directory}/calls.log"
echo "${tool} installing"
code=0
if [ -f "${directory}/${tool}.exit" ]; then code="$(cat "${directory}/${tool}.exit")"; fi
if [ "$code" != "0" ]; then echo "${tool} ERR! install failed" >&2; fi
exit "$code"
`, "utf8");
    await chmod(path.join(directory, tool), 493);
  }
  const calls = async () => (await readFile(path.join(directory, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { directory, calls, env: (fixture) => ({ PATH: `${directory}:${ghEnv(fixture.gh).PATH}` }) };
}

async function commitToDefaultBranch(fixture, files, message) {
  await git(fixture.seed, "pull", "--quiet", "origin", "trunk");
  for (const [name, content] of Object.entries(files)) {
    if (content === null) await git(fixture.seed, "rm", "--quiet", name);
    else {
      await writeFile(path.join(fixture.seed, name), content);
      await git(fixture.seed, "add", name);
    }
  }
  await git(fixture.seed, "commit", "--quiet", "-m", message);
  await git(fixture.seed, "push", "--quiet", "origin", "trunk");
}

test("prepare installs from the root lockfile after env provisioning and records the setup", async (t) => {
  const fixture = await withEnvGitignore(t);
  const stub = await packageManagerStub(t);
  await writeFile(path.join(fixture.control, ".env"), "SECRET=1\n");
  await commitToDefaultBranch(fixture, { "package-lock.json": "{}\n" }, "lockfile");

  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "npm setup" }, [0], stub.env(fixture));
  // The scope fields depend on the machine; the scope tests cover them.
  const { setup: { scope: _scope, scopeReason: _reason, resources: _resources, ...setup }, worktreePath, evidenceDir } = prepared.json;
  assert.deepEqual(prepared.json.provisionedEnv, [".env"]);
  assert.deepEqual(
    { ...setup, durationMs: typeof setup.durationMs, queuedMs: typeof setup.queuedMs, ranAt: typeof setup.ranAt },
    { ran: true, command: "npm ci --prefer-offline --no-audit --no-fund", source: "package-lock.json", passed: true, exitCode: 0, durationMs: "number", queuedMs: "number", logPath: path.join(evidenceDir, "setup.log"), ranAt: "string" },
  );
  assert.deepEqual(await stub.calls(), [`npm ci --prefer-offline --no-audit --no-fund in ${worktreePath}`]);
  assert.match(await readFile(setup.logPath, "utf8"), /npm installing/);
  const metadata = JSON.parse(await metadataFile(worktreePath));
  assert.equal(metadata.setup.passed, true);
  assert.deepEqual(Object.keys(metadata.setup.lockfiles), ["package-lock.json"]);
  assert.equal(metadata.verification, null);
  const info = await lifecycle(fixture, fixture.control, "info", { session: prepared.json.sessionId });
  assert.equal(info.json.setup.source, "package-lock.json");
  assert.equal(info.json.setup.lockfiles, undefined, "lockfile ids stay in the metadata");

  await commitToDefaultBranch(fixture, { "package-lock.json": null, "pnpm-lock.yaml": "lockfileVersion: 9\n" }, "pnpm");
  const pnpm = await lifecycle(fixture, fixture.control, "prepare", { slug: "pnpm setup" }, [0], stub.env(fixture));
  assert.equal(pnpm.json.setup.command, "pnpm install --frozen-lockfile --prefer-offline");
  assert.equal(pnpm.json.setup.source, "pnpm-lock.yaml");
  assert.equal((await stub.calls()).at(-1), `pnpm install --frozen-lockfile --prefer-offline in ${pnpm.json.worktreePath}`);
});

test("a setup in .mexxi.json wins over the lockfile, and an invalid one stops prepare before anything is made", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  for (const folder of ["apps/web", "tools"]) await mkdir(path.join(fixture.seed, folder), { recursive: true });
  await commitToDefaultBranch(fixture, {
    "package-lock.json": "{}\n",
    ".mexxi.json": `${JSON.stringify({ setup: " node -e \"console.log('custom setup ran')\" " })}\n`,
  }, "custom setup");
  const custom = await lifecycle(fixture, fixture.control, "prepare", { slug: "custom" }, [0], stub.env(fixture));
  assert.equal(custom.json.setup.source, ".mexxi.json");
  assert.equal(custom.json.setup.command, "node -e \"console.log('custom setup ran')\"");
  assert.match(await readFile(custom.json.setup.logPath, "utf8"), /custom setup ran/);
  assert.deepEqual(await stub.calls(), []);

  for (const [name, setup] of Object.entries({ "an empty setup": " ", "a non-string setup": ["npm", "ci"] })) {
    await commitRepositorySettings(fixture, `${JSON.stringify({ setup })}\n`, name);
    const refused = await lifecycle(fixture, fixture.control, "prepare", { slug: name }, [2], stub.env(fixture));
    assert.match(refused.stderr, /setup that is not a non-empty command string/, name);
  }
  const listed = await lifecycle(fixture, fixture.control, "list");
  assert.deepEqual(listed.json.workspaces.map((workspace) => workspace.sessionId), [custom.json.sessionId]);
});

test("without a setup or one clear lockfile, prepare installs nothing and says why", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  const none = await lifecycle(fixture, fixture.control, "prepare", { slug: "no lockfile" }, [0], stub.env(fixture));
  assert.deepEqual(none.json.setup, { ran: false, command: null, reason: "no lockfile and no setup in .mexxi.json; nothing was installed" });

  await commitToDefaultBranch(fixture, { "yarn.lock": "# yarn\n" }, "yarn");
  const yarn = await lifecycle(fixture, fixture.control, "prepare", { slug: "yarn" }, [0], stub.env(fixture));
  assert.equal(yarn.json.setup.ran, false);
  assert.match(yarn.json.setup.reason, /yarn\.lock does not name one install command; set setup/);

  await commitToDefaultBranch(fixture, { "package-lock.json": "{}\n" }, "two lockfiles");
  const both = await lifecycle(fixture, fixture.control, "prepare", { slug: "two lockfiles" }, [0], stub.env(fixture));
  assert.equal(both.json.setup.ran, false);
  assert.match(both.json.setup.reason, /more than one lockfile \(package-lock\.json, yarn\.lock\)/);
  assert.deepEqual(await stub.calls(), [], "nothing is guessed");
});

test("a failed setup rolls the new workspace back and prints the end of its log", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  await commitToDefaultBranch(fixture, { "package-lock.json": "{}\n" }, "lockfile");
  await writeFile(path.join(stub.directory, "npm.exit"), "7");

  const failed = await lifecycle(fixture, fixture.control, "prepare", { slug: "broken install" }, [2], stub.env(fixture));
  assert.match(failed.stderr, /setup failed in the new worktree \(npm ci --prefer-offline --no-audit --no-fund, exit 7\); the workspace was rolled back/);
  assert.match(failed.stderr, /npm ERR! install failed/);
  const worktreePath = path.join(fixture.worktrees, path.basename(fixture.control), "broken-install");
  const leftovers = await run("sh", ["-c", `ls -d ${fixture.worktrees}/*/broken-install* 2>/dev/null || true`]);
  assert.equal(leftovers.stdout.trim(), "", `${worktreePath} and its evidenceDir are gone`);
  assert.equal((await git(fixture.control, "branch", "--list", "agent/broken-install")).stdout.trim(), "");
  assert.deepEqual((await lifecycle(fixture, fixture.control, "list")).json.workspaces, []);
  assert.doesNotMatch((await git(fixture.control, "worktree", "list")).stdout, /broken-install/);
});

test("ibni setup reinstalls a session's dependencies and records it, printing a failure's tail", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  await commitToDefaultBranch(fixture, { "package-lock.json": "{}\n" }, "lockfile");
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "reinstall" }, [0], stub.env(fixture));
  const { sessionId, worktreePath } = prepared.json;
  assert.equal(prepared.json.setup.passed, true);

  const setup = await lifecycle(fixture, worktreePath, "setup", { session: sessionId }, [0], stub.env(fixture));
  assert.equal(setup.json.setup.passed, true);
  assert.deepEqual(await stub.calls(), Array(2).fill(`npm ci --prefer-offline --no-audit --no-fund in ${worktreePath}`));
  assert.equal(JSON.parse(await metadataFile(worktreePath)).setup.passed, true);

  await writeFile(path.join(stub.directory, "npm.exit"), "1");
  const failed = await lifecycle(fixture, worktreePath, "setup", { session: sessionId }, [1], stub.env(fixture));
  assert.equal(JSON.parse(failed.stdout).setup.passed, false);
  assert.match(JSON.parse(failed.stdout).setup.logTail, /install failed/);
  assert.equal(JSON.parse(await metadataFile(worktreePath)).setup.logTail, undefined, "the tail is printed, not stored");
});

test("ibni verify runs the verify command on the committed tree and gates publish", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "verified" });
  const { sessionId, worktreePath, evidenceDir, baseSha } = prepared.json;

  // At baseSha, before any commit, it is the baseline run.
  const baseline = await verify(fixture, prepared);
  assert.equal(baseline.json.baseline, true);
  assert.equal(baseline.json.passed, true);
  assert.equal(baseline.json.recorded, true);
  assert.equal(baseline.json.headSha, baseSha);
  assert.equal(baseline.json.commandSource, "default-branch");

  await writeFile(path.join(worktreePath, "feature.txt"), "feature\n");
  const dirty = await verify(fixture, prepared, [2]);
  assert.match(dirty.stderr, /uncommitted or untracked work[\s\S]*binds its result to a committed tree/);
  await git(worktreePath, "add", "feature.txt");
  await git(worktreePath, "commit", "--quiet", "-m", "feature");
  // Only the baseline tree was verified, so the commit's tree has no result.
  const unverified = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(unverified.json.published, false);
  assert.equal(unverified.json.requiresVerify, true);
  assert.match(unverified.json.reason, /another tree/);
  assert.match(unverified.json.nextAction, new RegExp(`^Run ibni verify --session ${sessionId} in the background.*publish again\\.$`));

  await commit(worktreePath, "FAIL", "\n", "break verify");
  const failed = await verify(fixture, prepared, [1]);
  const treeSha = (await git(worktreePath, "rev-parse", "HEAD^{tree}")).stdout.trim();
  // The scope fields depend on the machine; the scope tests cover them.
  const { scope: _scope, scopeReason: _reason, resources: _resources, ...failedRun } = failed.json;
  assert.deepEqual(
    { ...failedRun, durationMs: typeof failed.json.durationMs, queuedMs: typeof failed.json.queuedMs, ranAt: typeof failed.json.ranAt, logTail: typeof failed.json.logTail },
    {
      operation: "verify", sessionId, baseline: false, treeSha, headSha: (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim(),
      passed: false, exitCode: 1, durationMs: "number", queuedMs: "number", logPath: path.join(evidenceDir, `verify-${treeSha.slice(0, 12)}.log`), ranAt: "string",
      command: "npm run verify", commandSource: "default-branch", recorded: true, logTail: "string",
    },
  );
  assert.equal(failed.stdout.trim().split("\n").length, 1, "stdout is one line of JSON; the output went to the log");
  assert.match(await readFile(failed.json.logPath, "utf8"), /> verify/);
  const refusedPublish = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(refusedPublish.json.published, false);
  assert.equal(refusedPublish.json.requiresVerify, true);
  assert.match(refusedPublish.json.reason, /last ibni verify failed on this tree/);
  assert.match(refusedPublish.json.nextAction, new RegExp(`^Fix the failure \\(see .*verify-.*\\.log\\) and commit, then run ibni verify --session ${sessionId}`));

  await git(worktreePath, "rm", "--quiet", "FAIL");
  await git(worktreePath, "commit", "--quiet", "-m", "fix verify");
  const stalePublish = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(stalePublish.json.published, false);
  assert.match(stalePublish.json.reason, /last ibni verify ran on another tree/);
  assert.match(stalePublish.json.nextAction, new RegExp(`ibni verify --session ${sessionId}`));
  const passed = await verify(fixture, prepared);
  assert.equal(passed.json.passed, true);

  // Verified, then another commit: publish refuses the unverified tree.
  await commit(worktreePath, "later.txt", "later\n", "later change");
  const mismatch = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(mismatch.json.published, false);
  assert.equal(mismatch.json.requiresVerify, true);
  assert.match(mismatch.json.reason, /another tree/);
  await verify(fixture, prepared);
  assert.equal((await lifecycle(fixture, worktreePath, "publish", { session: sessionId })).json.published, true);

  const metadata = JSON.parse(await metadataFile(worktreePath));
  const timings = summarizeTimings(metadata);
  assert.deepEqual(timings.verify.history.map((entry) => entry.outcome), ["pass", "fail", "pass", "pass"]);
  assert.equal(metadata.verification.passed, true);
  assert.deepEqual(timings.steps.filter((step) => step.step === "verify").map((step) => step.outcome), ["succeeded", "failed", "failed", "succeeded", "succeeded"]);
});

test("ibni verify holds no lock while it runs and records nothing for a tree that changed meanwhile", async (t) => {
  const fixture = await createFixture(t);
  await commitRepositorySettings(fixture, `${JSON.stringify({ verify: "node -e \"setTimeout(() => {}, 2500)\"" })}\n`);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "slow verify" });
  const { sessionId, worktreePath } = prepared.json;
  const running = verify(fixture, prepared, [1]);
  await new Promise((resolve) => setTimeout(resolve, 800));
  // record takes the repository lock; it would wait if verify held it.
  const started = Date.now();
  await lifecycle(fixture, worktreePath, "record", { session: sessionId, qa: "0" });
  assert.ok(Date.now() - started < 2000, "record did not wait for the verify run");
  await commit(worktreePath, "meanwhile.txt", "meanwhile\n", "commit during verify");
  const result = await running;
  assert.equal(result.json.passed, true);
  assert.equal(result.json.recorded, false);
  assert.match(result.json.reason, /HEAD moved while verify ran/);
  assert.equal(JSON.parse(await metadataFile(worktreePath)).verification, null);
});

test("a verify command that leaves untracked files behind is not recorded, and ibni verify names them", async (t) => {
  const fixture = await createFixture(t);
  await commitRepositorySettings(fixture, `${JSON.stringify({ verify: "node -e \"require('fs').writeFileSync('report.txt', 'x')\"" })}\n`);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "messy verify" });
  const result = await verify(fixture, prepared, [1]);
  assert.equal(result.json.passed, true);
  assert.equal(result.json.recorded, false);
  assert.match(result.json.reason, /not clean when verify ended \(\?\? report\.txt\).*gitignore what the verify command writes/);
});

test("ibni verify records a green CI baseline of the exact base tree without running anything", async (t) => {
  const fixture = await createFixture(t);
  // The tree fails verify locally, so a passing result proves nothing ran.
  await commitToDefaultBranch(fixture, { FAIL: "\n" }, "a tree that fails locally");
  const sha = await optInToBaselineReuse(fixture);
  await setCheckRuns(fixture, [checkRun(sha)]);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "reused" });
  assert.equal(prepared.json.baseline.reused, true);

  const reused = await verify(fixture, prepared);
  assert.equal(reused.json.passed, true);
  assert.equal(reused.json.baseline, true);
  assert.deepEqual([reused.json.exitCode, reused.json.durationMs, reused.json.logPath], [null, 0, null]);
  assert.deepEqual(reused.json.reused, { check: "verify", sha, url: "https://github.com/alexportelli12/example/actions/runs/11/job/1" });

  // Any other tree runs for real.
  await commit(prepared.json.worktreePath, "feature.txt", "feature\n", "feature");
  const real = await verify(fixture, prepared, [1]);
  assert.equal(real.json.passed, false);
  assert.equal(real.json.reused, undefined);
});

test("ibni verify runs the branch's verify only when the default branch has none at all", async (t) => {
  const fixture = await createFixture(t);
  const branchSettings = `${JSON.stringify({ verify: "node -e \"console.log('branch gate')\"" })}\n`;
  const guarded = await lifecycle(fixture, fixture.control, "prepare", { slug: "has a gate" });
  await commit(guarded.json.worktreePath, ".mexxi.json", branchSettings, "try to swap the gate");
  await commit(guarded.json.worktreePath, "FAIL", "\n", "and fail the real one");
  const kept = await verify(fixture, guarded, [1]);
  assert.equal(kept.json.command, "npm run verify");
  assert.equal(kept.json.commandSource, "default-branch");

  await commitToDefaultBranch(fixture, { "package.json": null }, "no verify command at all");
  const lesti = await lifecycle(fixture, fixture.control, "prepare", { slug: "lesti" });
  await commit(lesti.json.worktreePath, ".mexxi.json", branchSettings, "name a verify command");
  const added = await verify(fixture, lesti);
  assert.equal(added.json.command, "node -e \"console.log('branch gate')\"");
  assert.equal(added.json.commandSource, "branch");
  assert.match(await readFile(added.json.logPath, "utf8"), /branch gate/);
});

test("adopt reports dependencies and verify state without acting on them", async (t) => {
  const fixture = await createFixture(t);
  const stub = await packageManagerStub(t);
  await commitToDefaultBranch(fixture, { "package-lock.json": "{}\n" }, "lockfile");
  const sessionA = await lifecycle(fixture, fixture.control, "prepare", { slug: "adopt deps" }, [0], stub.env(fixture));
  const { worktreePath, branch } = sessionA.json;
  await publishAndMark(fixture, sessionA, "first\n", 7);
  let head = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 7, "OPEN");
  await setGhHead(fixture.gh, 7, branch, head);

  const current = await lifecycle(fixture, fixture.control, "adopt", { pr: "https://example.test/pull/7" }, [0], stub.env(fixture));
  assert.equal(current.json.dependencies.current, true);
  assert.match(current.json.dependencies.reason, /installed from package-lock\.json/);
  assert.deepEqual(current.json.verified, { current: true });

  // A published lockfile change: adopt says to run setup, and runs nothing.
  const sessionB = { json: { ...sessionA.json, sessionId: current.json.sessionId } };
  await commit(worktreePath, "package-lock.json", "{\"changed\":true}\n", "bump a dependency");
  await recordEvidence(fixture, sessionB);
  assert.equal((await lifecycle(fixture, worktreePath, "publish", { session: sessionB.json.sessionId })).json.published, true);
  head = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhHead(fixture.gh, 7, branch, head);
  const stale = await lifecycle(fixture, fixture.control, "adopt", { pr: "https://example.test/pull/7" }, [0], stub.env(fixture));
  assert.deepEqual(stale.json.dependencies, {
    current: false,
    reason: "the lockfiles changed since the last setup",
    nextAction: `Run ibni setup --session ${stale.json.sessionId} to install dependencies in the worktree.`,
  });
  assert.equal((await stub.calls()).length, 1, "only prepare installed");
});

test("a workspace from before ibni ran setup and verify still adopts and publishes, told what to run", async (t) => {
  const fixture = await createFixture(t);
  const sessionA = await lifecycle(fixture, fixture.control, "prepare", { slug: "legacy" });
  const { worktreePath, branch } = sessionA.json;
  await publishAndMark(fixture, sessionA, "first\n", 7);
  const head = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 7, "OPEN");
  await setGhHead(fixture.gh, 7, branch, head);
  // Metadata as an older ibni wrote it: no setup, no verification, evidence on HEAD's tree.
  const gitDirectory = (await git(worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
  const file = path.join(gitDirectory, "implementation-workspace.json");
  const { setup: _setup, verification: _verification, ...legacy } = JSON.parse(await readFile(file, "utf8"));
  legacy.records = legacy.records.filter((record) => record.source !== "ibni");
  await writeFile(file, `${JSON.stringify(legacy, null, 2)}\n`);

  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: "https://example.test/pull/7" });
  const sessionId = adopted.json.sessionId;
  assert.equal(adopted.json.dependencies.current, null);
  assert.match(adopted.json.dependencies.reason, /prepared before ibni recorded its setup/);
  assert.match(adopted.json.dependencies.nextAction, new RegExp(`ibni setup --session ${sessionId}`));
  assert.equal(adopted.json.verified.current, false);
  assert.match(adopted.json.verified.nextAction, new RegExp(`ibni verify --session ${sessionId}`));
  assert.deepEqual([adopted.json.setup, adopted.json.verification], [null, null]);

  await commit(worktreePath, "follow-up.txt", "follow-up\n", "follow-up");
  const evidenced = { ...legacy, sessionId, evidenceTreeSha: (await git(worktreePath, "rev-parse", "HEAD^{tree}")).stdout.trim() };
  await writeFile(file, `${JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), evidenceTreeSha: evidenced.evidenceTreeSha }, null, 2)}\n`);
  const refused = await lifecycle(fixture, worktreePath, "publish", { session: sessionId });
  assert.equal(refused.json.published, false);
  assert.match(refused.json.reason, /evidence predates ibni verify/);
  assert.match(refused.json.nextAction, new RegExp(`^Run ibni verify --session ${sessionId} in the background`));
  await recordEvidence(fixture, { json: { worktreePath, sessionId } });
  assert.equal((await lifecycle(fixture, worktreePath, "publish", { session: sessionId })).json.published, true);
});

async function writeMetadataFile(worktreePath, change) {
  const gitDirectory = (await git(worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
  const file = path.join(gitDirectory, "implementation-workspace.json");
  const metadata = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify(change(metadata), null, 2));
}

// Every time in the metadata moved back by days, as if nothing happened since.
const aged = (days) => (metadata) => {
  const back = (iso) => (iso ? new Date(Date.parse(iso) - days * 86_400_000).toISOString() : iso);
  return {
    ...metadata, createdAt: back(metadata.createdAt), updatedAt: back(metadata.updatedAt),
    steps: (metadata.steps ?? []).map((step) => ({ ...step, startedAt: back(step.startedAt), endedAt: back(step.endedAt) })),
    records: (metadata.records ?? []).map((record) => ({ ...record, at: back(record.at) })),
  };
};


test("the run log records a finished CI wait and a removed workspace under the runId prepare assigned and adopt kept", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "logged" });
  const { sessionId, worktreePath, branch } = prepared.json;
  const { runId, createdAt } = JSON.parse(await metadataFile(worktreePath));
  assert.match(runId, /^[0-9a-f]{24}$/);
  await publishAndMark(fixture, prepared, "feature\n", 11);
  const headSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 11, "OPEN");
  await setGhHead(fixture.gh, 11, branch, headSha);
  await lifecycle(fixture, fixture.control, "record", { session: sessionId, review: "2", accepted: "1" });

  // Catches: a timed-out wait missing from the log, though /wettaq reports
  // the run as pending there, or counted as a finished CI round.
  await setGhChecks(fixture.gh, 11, [ghCheck("slow", "pending")]);
  await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId, "timeout-minutes": "0.005" }, [1]);
  assert.deepEqual((await runLog(fixture)).map(({ outcome, ci }) => [outcome, ci.rounds]), [["ci-pending", 0]]);
  await setGhChecks(fixture.gh, 11, [ghCheck("verify", "fail")]);
  await lifecycleJson(fixture, fixture.control, "ci-wait", { session: sessionId }, [1]);
  await setGhChecks(fixture.gh, 11, [ghCheck("verify", "pass")]);
  await lifecycle(fixture, fixture.control, "ci-wait", { session: sessionId });

  // Catches: adopt minting a new runId, so a follow-up looks like another run.
  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: "https://example.test/pull/11" });
  assert.equal(JSON.parse(await metadataFile(worktreePath)).runId, runId);

  await pretendMerged(fixture, prepared);
  await setGhState(fixture.gh, 11, "MERGED");
  await rm(path.join(fixture.gh, "11.head"));
  await setGhMergeCommit(fixture.gh, 11, (await git(fixture.control, "rev-parse", "HEAD")).stdout.trim());
  const cleaned = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  assert.equal(cleaned.json.removedCount, 1);

  const lines = await runLog(fixture);
  assert.deepEqual(lines.map(({ event, outcome, ci }) => [event, outcome, ci.state, ci.rounds]),
    [["ci", "ci-pending", "pending", 0], ["ci", "ci-failed", "failed", 1], ["ci", "green", "green", 2], ["removed", "merged", "green", 2]]);
  const [, , green, removed] = lines;
  assert.deepEqual(Object.keys(removed), ["version", "runId", "recordedAt", "event", "repository", "branch", "worktreePath", "prUrl", "startedAt", "outcome", "steps", "verify", "review", "qa", "ci"]);
  assert.deepEqual([green.version, green.runId, green.repository, green.branch, green.worktreePath, green.prUrl],
    [1, runId, "control", branch, worktreePath, "https://example.test/pull/11"]);
  assert.equal(green.startedAt, createdAt);
  assert.deepEqual([removed.runId, removed.verify, removed.review, removed.qa], [runId, { attempts: 1, failed: 0 }, { passes: 1, findings: 2, accepted: 1 }, { passes: 0, findings: 0 }]);
  assert.ok(removed.steps.prepare >= 0 && removed.steps["ci-wait"] >= 0 && removed.steps.adopt >= 0);
  assert.equal(adopted.json.sessionId !== sessionId, true);
});

test("a workspace from before runIds is logged under its first session id and its createdAt", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { pruneAfterDays: 1 } }));
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "old run" });
  await writeMetadataFile(prepared.json.worktreePath, (metadata) => { const { runId: _runId, ...rest } = aged(3)(metadata); return rest; });
  const { createdAt } = JSON.parse(await metadataFile(prepared.json.worktreePath));
  await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  const [line] = await runLog(fixture);
  assert.deepEqual([line.event, line.outcome, line.runId, line.startedAt, line.prUrl, line.ci], ["removed", "abandoned", prepared.json.sessionId, createdAt, null, { rounds: 0, state: null }]);
});

test("cleanup prunes idle workspaces without a PR or with a closed one, keeping unpushed branches and everything in use", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(fixture.config, JSON.stringify({ paths: { worktreeRoot: fixture.worktrees }, workflow: { pruneAfterDays: 2 } }));
  const make = (slug) => lifecycle(fixture, fixture.control, "prepare", { slug });
  const abandoned = await make("abandoned");
  await commit(abandoned.json.worktreePath, "local.txt", "only here\n", "work on no remote");
  const closed = await make("closed");
  await publishAndMark(fixture, closed, "closed\n", 12);
  await setGhState(fixture.gh, 12, "CLOSED");
  const recent = await make("recent");
  const dirty = await make("dirty");
  await writeFile(path.join(dirty.json.worktreePath, "scratch.txt"), "uncommitted\n");
  const handLocked = await make("hand locked");
  const busy = await make("busy");
  for (const workspace of [abandoned, closed, dirty, handLocked, busy]) await writeMetadataFile(workspace.json.worktreePath, aged(3));
  await writeMetadataFile(recent.json.worktreePath, aged(1));
  await git(fixture.control, "worktree", "unlock", handLocked.json.worktreePath);
  await git(fixture.control, "worktree", "lock", "--reason", "keeping this one", handLocked.json.worktreePath);
  // A live verify run of the busy session holds a slot.
  const slot = path.join(fixture.worktrees, ".ibni", "slots", "slot-0");
  await mkdir(slot, { recursive: true });
  await writeFile(path.join(slot, "owner.json"), JSON.stringify({ sessionId: busy.json.sessionId, kind: "verify", hostname: os.hostname(), pid: process.pid }));

  const next = await make("next");
  const { removed, kept } = next.json.cleanup;
  const byPath = (list, workspace) => list.find((row) => row.worktreePath === workspace.json.worktreePath);
  // Catches: a pruned branch deleted while its commits are on no remote.
  assert.deepEqual(
    [byPath(removed, abandoned).pruned, byPath(removed, abandoned).outcome, byPath(removed, abandoned).keptBranch, byPath(removed, abandoned).branchDeleted],
    [true, "abandoned", abandoned.json.branch, false],
  );
  assert.match(byPath(removed, abandoned).reason, /no recorded pull request and idle for 3 days/);
  assert.equal((await git(fixture.control, "rev-parse", "--verify", abandoned.json.branch)).code, 0);
  assert.deepEqual([byPath(removed, closed).outcome, byPath(removed, closed).branchDeleted], ["closed", true]);
  assert.equal(await pathExists(`${closed.json.worktreePath}.evidence`), false);
  // Catches: pruning what is recent, dirty, locked by a person or in use.
  assert.match(byPath(kept, recent).reason, /pruned once idle for 2 days/);
  assert.match(byPath(kept, dirty).reason, /uncommitted or untracked work/);
  assert.match(byPath(kept, handLocked).reason, /locked by hand: keeping this one/);
  assert.match(byPath(kept, busy).reason, /run of this session is in progress/);
  assert.deepEqual((await runLog(fixture)).map(({ outcome, branch }) => [outcome, branch]).sort(),
    [["abandoned", abandoned.json.branch], ["closed", closed.json.branch]].sort());
});

test("adopt records the verified tree when an interrupted publication reached the remote", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "interrupted receipt" });
  const { worktreePath, branch } = prepared.json;
  await publishAndMark(fixture, prepared, "feature\n", 12);
  const prUrl = "https://example.test/pull/12";
  await setGhState(fixture.gh, 12, "OPEN");
  const headSha = await commit(worktreePath, "follow-up.txt", "follow-up\n", "follow up");
  const { json: { treeSha } } = await verify(fixture, prepared);
  // The pending operation is durable before push, but the new receipt is not.
  await writeMetadataFile(worktreePath, (metadata) => ({
    ...metadata,
    pendingOperation: { type: "publication", headSha, treeSha, priorPublishedSha: metadata.publishedSha, startedAt: new Date().toISOString() },
  }));
  await git(worktreePath, "push", "--quiet", "origin", branch);
  await setGhHead(fixture.gh, 12, branch, headSha);

  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  assert.deepEqual(adopted.json.settled, { type: "publication", outcome: "pushed", headSha });
  assert.equal(adopted.json.publishedSha, headSha);
  assert.equal(adopted.json.evidenceTreeSha, treeSha);
  assert.ok(adopted.json.evidenceRecordedAt);
});

test("adopt resolves duplicate recorders, a reviewer's push and an interrupted publish, and still refuses lost work", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "owner" });
  const { worktreePath, branch } = prepared.json;
  await publishAndMark(fixture, prepared, "feature\n", 13);
  const prUrl = "https://example.test/pull/13";
  const publishedSha = (await git(worktreePath, "rev-parse", "HEAD")).stdout.trim();
  await setGhState(fixture.gh, 13, "OPEN");
  await setGhHead(fixture.gh, 13, branch, publishedSha);
  // A second workspace recorded the same URL on another branch.
  const stray = await lifecycle(fixture, fixture.control, "prepare", { slug: "stray" });
  await publishAndMark(fixture, stray, "stray\n", 13);

  // A reviewer pushes a commit to the pull request's branch.
  const reviewer = path.join(fixture.root, "reviewer");
  await run("git", ["clone", "--quiet", "--branch", branch, fixture.remote, reviewer]);
  await git(reviewer, "config", "user.name", "Reviewer");
  await git(reviewer, "config", "user.email", "reviewer@example.test");
  const reviewed = await commit(reviewer, "suggestion.txt", "suggested\n", "apply suggestion");
  await git(reviewer, "push", "--quiet", "origin", branch);
  await setGhHead(fixture.gh, 13, branch, reviewed);

  // Catches: duplicates refused although one workspace plainly owns the PR,
  // or a clean worktree left behind a reviewer's push.
  const adopted = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  assert.equal(adopted.json.worktreePath, worktreePath);
  assert.deepEqual(adopted.json.passedOver.map((entry) => entry.worktreePath), [stray.json.worktreePath]);
  assert.deepEqual(adopted.json.fastForwarded, { from: publishedSha, to: reviewed });
  assert.equal((await git(worktreePath, "rev-parse", "HEAD")).stdout.trim(), reviewed);
  assert.equal(JSON.parse(await metadataFile(worktreePath)).publishedSha, reviewed);
  assert.equal(adopted.json.verified.current, false);

  // Catches: an interrupted publish from a dead session blocking adoption for good.
  await writeMetadataFile(worktreePath, (metadata) => ({ ...metadata, pendingOperation: { type: "publication", headSha: "f".repeat(40), priorPublishedSha: reviewed, startedAt: new Date().toISOString() } }));
  const settled = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl });
  assert.deepEqual(settled.json.settled, { type: "publication", outcome: "not pushed" });
  assert.equal(JSON.parse(await metadataFile(worktreePath)).pendingOperation, null);

  // Kept refusals: a publish whose outcome is unknown, and diverged history.
  await writeMetadataFile(worktreePath, (metadata) => ({ ...metadata, pendingOperation: { type: "publication", headSha: "f".repeat(40), priorPublishedSha: "e".repeat(40), startedAt: new Date().toISOString() } }));
  const unclear = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl }, [2]);
  assert.match(unclear.stderr, /incomplete publication operation whose outcome adopt cannot prove/);
  await writeMetadataFile(worktreePath, (metadata) => ({ ...metadata, pendingOperation: null }));
  await commit(worktreePath, "local.txt", "local\n", "local work");
  const another = await commit(reviewer, "more.txt", "more\n", "another suggestion");
  await git(reviewer, "push", "--quiet", "origin", branch);
  await setGhHead(fixture.gh, 13, branch, another);
  const before = await metadataFile(worktreePath);
  const diverged = await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl }, [2]);
  assert.match(diverged.stderr, /do not all match/);
  assert.equal(await metadataFile(worktreePath), before);
  // Two recorders on the PR's branch is still ambiguous.
  await writeMetadataFile(stray.json.worktreePath, (metadata) => ({ ...metadata, branch }));
  assert.match((await lifecycle(fixture, fixture.control, "adopt", { pr: prUrl }, [2])).stderr, /ownership is ambiguous|unexpected branch/);
});

// Recorded from ss -ltnpH and lsof -nP -iTCP:4551 -sTCP:LISTEN -Fpc.
const SS_SAMPLE = `LISTEN 0      511        127.0.0.1:4551      0.0.0.0:*    users:(("node",pid=1234,fd=20))
LISTEN 0      4096          [::]:4552         [::]:*    users:(("vite",pid=99,fd=3),("node",pid=98,fd=3))
LISTEN 0      128        0.0.0.0:22        0.0.0.0:*
`;
const LSOF_SAMPLE = "p1234\ncnode\np1240\ncnext-server\n";

test("port holders are read from ss and lsof output, and verify names what holds a bound port", async (t) => {
  // Catches: a holder lost to IPv6 brackets, several processes on one port,
  // or a socket another user owns given a made-up pid.
  assert.deepEqual(parseSsListeners(SS_SAMPLE), [
    { port: 4551, pid: 1234, command: "node" },
    { port: 4552, pid: 99, command: "vite" },
    { port: 4552, pid: 98, command: "node" },
    { port: 22, pid: null, command: null },
  ]);
  assert.deepEqual(parseLsofListeners(LSOF_SAMPLE, 4551), [{ port: 4551, pid: 1234, command: "node" }, { port: 4551, pid: 1240, command: "next-server" }]);
  assert.deepEqual(parseLsofListeners("", 4551), []);

  const fixture = await createFixture(t);
  const probe = await listen(0);
  const first = probe.address().port + 1;
  probe.close();
  await portsConfig(fixture, { first, last: first + 9, blockSize: 5 });
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "held port" });
  const squatter = await listen(prepared.json.ports.first + 1);
  t.after(() => squatter.close());
  const refused = await verify(fixture, prepared, [2]);
  // The command is the process's name as the kernel reports it (node, or its main thread's).
  assert.match(refused.stderr, new RegExp(`port ${first + 1} is held by \\S+ \\(pid ${process.pid}\\); stop it`));
  assert.match(refused.stderr, new RegExp(`holders: \\[\\{"port":${first + 1},"pid":${process.pid},"command":"[^"]+"\\}\\]`));
});

// Break: a legacy review worktree left behind after its pull request is done,
// removed while still open, or counted as a run in the run log.
test("cleanup keeps a legacy review worktree while its pull request is open and removes it, with no run-log line, once it merges or closes", async (t) => {
  const fixture = await createFixture(t);
  const head = (await git(fixture.control, "rev-parse", "HEAD")).stdout.trim();
  const makeLegacyReview = async (number) => {
    const worktreePath = path.join(fixture.worktrees, `review-${number}`);
    await mkdir(fixture.worktrees, { recursive: true });
    await git(fixture.control, "worktree", "add", "--quiet", "--lock", "--reason", `Coding agent implementation review-${number}`, "--detach", worktreePath, head);
    const gitDirectory = (await git(worktreePath, "rev-parse", "--absolute-git-dir")).stdout.trim();
    const commonDirectory = (await git(fixture.control, "rev-parse", "--absolute-git-dir")).stdout.trim();
    await writeFile(path.join(gitDirectory, "implementation-workspace.json"), JSON.stringify({
      version: 1,
      remote: "origin",
      baseSha: head,
      commonDirectory,
      worktreePath,
      review: { slug: "acme/widgets", number, headSha: head, prUrl: `https://github.com/acme/widgets/pull/${number}` },
    }));
    return worktreePath;
  };
  await setGhState(fixture.gh, 21, "OPEN");
  await setGhState(fixture.gh, 22, "CLOSED");
  const openPath = await makeLegacyReview(21);
  const donePath = await makeLegacyReview(22);

  const cleanup = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  const byPath = new Map(cleanup.json.results.map((row) => [row.worktreePath, row]));
  assert.deepEqual([byPath.get(openPath).decision, byPath.get(openPath).reason], ["protect", "the pull request under review is open"]);
  assert.equal(byPath.get(donePath).removed, true);
  assert.equal(await pathExists(openPath), true);
  assert.equal(await pathExists(donePath), false);
  assert.equal(await pathExists(path.join(fixture.worktrees, ".ibni", "runs.jsonl")), false, "a review is no run");
});

// Break: omitting --session inside an owned worktree or its evidenceDir fails,
// records steps under undefined, or erroneously infers a session outside an owned worktree.
test("session commands infer --session from cwd inside an owned worktree or evidenceDir and refuse outside one", async (t) => {
  const fixture = await createFixture(t);
  const prepared = await lifecycle(fixture, fixture.control, "prepare", { slug: "inferred" });
  const { sessionId, worktreePath, evidenceDir } = prepared.json;
  const nested = path.join(worktreePath, "sub");
  await mkdir(nested);
  await commit(worktreePath, "sub/feature.txt", "feature\n", "feature");
  await mkdir(path.join(evidenceDir, "shots"), { recursive: true });
  await writeFile(path.join(evidenceDir, "shots", "after.png"), "png");

  // Inside the worktree (root and nested dir) and its evidenceDir, --session can be omitted.
  const infoFromWorktree = await lifecycle(fixture, nested, "info");
  assert.equal(infoFromWorktree.json.sessionId, sessionId);
  const infoFromEvidence = await lifecycle(fixture, path.join(evidenceDir, "shots"), "info");
  assert.equal(infoFromEvidence.json.sessionId, sessionId);
  const media = await lifecycle(fixture, path.join(evidenceDir, "shots"), "publish-media");
  assert.deepEqual(media.json.files.map((file) => file.file), ["shots/after.png"]);
  const verified = await lifecycle(fixture, nested, "verify");
  assert.equal(verified.json.sessionId, sessionId);
  assert.equal(verified.json.passed, true);
  const recorded = await lifecycle(fixture, worktreePath, "record", { qa: "0" });
  assert.equal(recorded.json.sessionId, sessionId);
  const published = await lifecycle(fixture, worktreePath, "publish");
  assert.equal(published.json.published, true);
  const marked = await lifecycle(fixture, worktreePath, "mark-pr", { url: "https://github.com/acme/widgets/pull/55" });
  assert.equal(marked.json.prUrl, "https://github.com/acme/widgets/pull/55");

  const metadata = JSON.parse(await metadataFile(worktreePath));
  assert.deepEqual(
    metadata.steps.map(({ step, sessionId: sid }) => [step, sid]),
    [["prepare", sessionId], ["publish-media", sessionId], ["verify", sessionId], ["publish", sessionId], ["mark-pr", sessionId]],
  );

  // Outside an owned worktree (control checkout or unrelated directory), omitting --session is refused.
  const fromControl = await lifecycle(fixture, fixture.control, "info", {}, [2]);
  assert.match(fromControl.stderr, /the operation requires --session <session-id>/);
  const outside = await mkdtemp(path.join(os.tmpdir(), "ibni-no-session-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const fromOutside = await lifecycle(fixture, outside, "verify", {}, [2]);
  assert.match(fromOutside.stderr, /the operation requires --session <session-id>/);
});

// Break: prepare silently omits missing .env.example keys or leaks secret values in envWarnings.
test("prepare reports envWarnings for .env.example keys missing from .env and .env.local without leaking values", async (t) => {
  const fixture = await createFixture(t);
  await commitToDefaultBranch(fixture, {
    ".gitignore": ".env\n.env.local\n",
    ".env.example": "# Database\nDATABASE_URL=postgres://example-placeholder\nAPI_KEY=secret-example-val\nexport FEATURE_FLAG=true\n",
  }, "add env example");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  await writeFile(path.join(fixture.control, ".env"), "DATABASE_URL=postgres://real-secret-value\n");

  const partial = await lifecycle(fixture, fixture.control, "prepare", { slug: "env parity partial" });
  assert.equal(partial.json.envWarnings.length, 1);
  assert.match(partial.json.envWarnings[0], /API_KEY/);
  assert.match(partial.json.envWarnings[0], /FEATURE_FLAG/);
  assert.doesNotMatch(partial.json.envWarnings[0], /DATABASE_URL/);
  assert.doesNotMatch(partial.json.envWarnings[0], /real-secret-value|secret-example-val|example-placeholder/);

  // Adding the remaining keys in .env.local satisfies parity and yields an empty envWarnings array.
  await writeFile(path.join(fixture.control, ".env.local"), "API_KEY=actual-api-secret\nFEATURE_FLAG=1\n");
  const complete = await lifecycle(fixture, fixture.control, "prepare", { slug: "env parity complete" });
  assert.deepEqual(complete.json.envWarnings, []);

  // Without .env.example, envWarnings is empty.
  await commitToDefaultBranch(fixture, { ".env.example": null }, "remove env example");
  await git(fixture.control, "pull", "--quiet", "--ff-only");
  const absent = await lifecycle(fixture, fixture.control, "prepare", { slug: "env parity none" });
  assert.deepEqual(absent.json.envWarnings, []);
});

// Break: stray Playwright dump files pile up in worktreeRoot, get deleted during
// dry-run, or cleanup deletes fresh or unrelated files.
test("cleanup sweeps stale top-level Playwright dump files under worktreeRoot and preserves fresh or unrelated files", async (t) => {
  const fixture = await createFixture(t);
  await mkdir(fixture.worktrees, { recursive: true });
  const oldTime = new Date(Date.now() - 3 * 86_400_000);
  const freshTime = new Date(Date.now() - 12 * 3_600_000);

  const staleFiles = [
    path.join(fixture.worktrees, "page-2026-04-01T10-00-00.yml"),
    path.join(fixture.worktrees, "page-2026-04-01T10-00-00.png"),
    path.join(fixture.worktrees, "console-2026-04-01T10-00-00.log"),
  ];
  const keptFiles = [
    path.join(fixture.worktrees, "page-2026-12-28T10-00-00.png"),
    path.join(fixture.worktrees, "unrelated.log"),
  ];
  for (const file of staleFiles) {
    await writeFile(file, "stale\n");
    await utimes(file, oldTime, oldTime);
  }
  await writeFile(keptFiles[0], "fresh\n");
  await utimes(keptFiles[0], freshTime, freshTime);
  await writeFile(keptFiles[1], "keep\n");
  await utimes(keptFiles[1], oldTime, oldTime);

  const dry = await lifecycle(fixture, fixture.control, "cleanup");
  assert.equal(dry.json.looseMedia.count, 3);
  assert.equal(dry.json.looseMedia.removed, 0);
  assert.deepEqual(dry.json.looseMedia.paths, [...staleFiles].sort());
  for (const file of staleFiles) assert.equal(await pathExists(file), true, "dry-run deletes nothing");

  const swept = await lifecycle(fixture, fixture.control, "cleanup", { "dry-run": "false" });
  assert.equal(swept.json.looseMedia.count, 3);
  assert.equal(swept.json.looseMedia.removed, 3);
  assert.deepEqual(swept.json.looseMedia.paths, [...staleFiles].sort());
  for (const file of staleFiles) assert.equal(await pathExists(file), false, `${file} was removed`);
  for (const file of keptFiles) assert.equal(await pathExists(file), true, `${file} was preserved`);
});

// Break: an oversized tour image fails to auto-compress, mutates the original
// file in evidenceDir, or an incompressible oversized tour silently bypasses MAX_TOUR_BYTES.
test("publish-tour auto-compresses oversized images without modifying evidenceDir and still refuses incompressible oversized tours", async (t) => {
  const { prepared, run: runIbni, writeTour } = await openPullRequest(t, "tour compress");
  const { evidenceDir } = prepared.json;

  // An incompressible bogus 3 MB file still hits the size limit error.
  await writeFile(path.join(evidenceDir, "bogus.png"), Buffer.alloc(3 * 1024 * 1024, 65));
  await writeTour(tourWith({ screens: [{ caption: "Too big", after: { image: "bogus.png", alt: "Too big" } }] }));
  assert.match((await runIbni("publish-tour", { "dry-run": "true" }, [2])).stderr, /GitHub stops loading artifacts/);

  // A real high-resolution noisy PNG (> 2.4 MB so base64 exceeds 3 MB) shrinks via ffmpeg when available.
  const hasFfmpeg = (await run("ffmpeg", ["-version"], { cwd: evidenceDir, allowedExitCodes: [0, 1] }).catch(() => ({ code: 1 }))).code === 0;
  if (hasFfmpeg) {
    const bigPng = path.join(evidenceDir, "big.png");
    await run("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "rgbtestsrc=size=2200x1600,noise=alls=80:allf=t", "-frames:v", "1", "-compression_level", "0", bigPng], { cwd: evidenceDir });
    const original = await readFile(bigPng);
    assert.ok(original.length > 2.4 * 1024 * 1024, `generated PNG is large enough to exceed 3 MB in base64 (got ${original.length} bytes)`);
    await writeTour(tourWith({ screens: [{ caption: "Shrunk", after: { image: "big.png", alt: "Big shot" } }] }));
    const dry = await runIbni("publish-tour", { "dry-run": "true" });
    assert.ok(dry.json.bytes <= 3 * 1024 * 1024);
    const html = await readFile(dry.json.previewPath, "utf8");
    assert.match(html, /<img src="data:image\/(webp|jpeg);base64,/);
    assert.deepEqual(await readFile(bigPng), original, "original file in evidenceDir is untouched");
  }
});
