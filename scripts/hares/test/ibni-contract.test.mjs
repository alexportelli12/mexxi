// Pins the exact ibni JSON fields hares reads by running the repository's real
// ibni against a temporary repository, so an ibni change that breaks hares
// fails mexxi's own verify.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createIbniLink, IBNI_FIELDS, ibniSnapshot, parseWorkspaceOutput } from "../lib/ibni-link.mjs";
import { runTrack } from "../lib/run-track.mjs";
import { tempDir } from "./helpers.mjs";

const ibniEntry = fileURLToPath(new URL("../../ibni/ibni.mjs", import.meta.url));

function fixture(t) {
  const root = tempDir(t, "hares-ibni-");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const remote = path.join(root, "remote.git");
  const seed = path.join(root, "seed");
  const control = path.join(root, "control");
  const worktrees = path.join(root, "worktrees");
  git(root, "init", "-q", "--bare", remote);
  git(root, "-C", remote, "symbolic-ref", "HEAD", "refs/heads/main");
  git(root, "init", "-q", "--initial-branch=main", seed);
  git(seed, "config", "user.email", "test@example.com");
  git(seed, "config", "user.name", "Test");
  writeFileSync(path.join(seed, "README.md"), "initial\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "initial");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, control);
  // prepare may ask gh about merged workspaces; the stub always fails, so the test never reaches GitHub.
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(bin, "gh"), 0o755);
  const config = path.join(root, "config.json");
  writeFileSync(config, JSON.stringify({ paths: { worktreeRoot: worktrees } }));
  const env = { ...process.env, MEXXI_CONFIG: config, PATH: `${bin}:${process.env.PATH}` };
  return { control, worktrees, env };
}

const hasField = (value, field) => field.split(".").reduce((node, key) => (node === undefined || node === null ? undefined : node[key]), value) !== undefined;

test("the ibni fields hares reads exist in prepare, list, info and stats output", async (t) => {
  const { control, worktrees, env } = fixture(t);
  const ibni = (...args) => JSON.parse(execFileSync(process.execPath, [ibniEntry, ...args], { cwd: control, env, encoding: "utf8" }));
  const prepareText = execFileSync(process.execPath, [ibniEntry, "prepare", "--slug", "hares contract"], { cwd: control, env, encoding: "utf8" });
  const prepared = JSON.parse(prepareText);
  for (const field of IBNI_FIELDS.prepare) assert.ok(hasField(prepared, field), `prepare prints ${field}`);
  assert.deepEqual(parseWorkspaceOutput(`output:\n${prepareText}\n`, worktrees), {
    operation: "prepare", sessionId: prepared.sessionId, worktreePath: prepared.worktreePath, branch: prepared.branch,
  });
  assert.equal(parseWorkspaceOutput(prepareText, path.join(worktrees, "elsewhere")), null, "a worktree outside the root is not linked");

  const listed = ibni("list");
  const entry = listed.workspaces.find((workspace) => workspace.sessionId === prepared.sessionId);
  for (const field of IBNI_FIELDS.list) assert.ok(hasField(entry, field), `list shows ${field}`);
  const info = ibni("info", "--session", prepared.sessionId);
  for (const field of IBNI_FIELDS.info) assert.ok(field in info, `info shows ${field}`);
  assert.equal(info.prUrl, null);

  // ibni verify records its own runs where hares reads them; this repository has no verify command, so it fails.
  const verified = spawnSync(process.execPath, [ibniEntry, "verify", "--session", prepared.sessionId], { cwd: control, env, encoding: "utf8" });
  assert.equal(verified.status, 1);
  assert.equal(JSON.parse(verified.stdout).passed, false);
  ibni("record", "--session", prepared.sessionId, "--verify", "fail");
  ibni("record", "--session", prepared.sessionId, "--verify", "pass");
  // One graded pass of each kind, so every per-pass field hares reads is there to check.
  ibni("record", "--session", prepared.sessionId, "--review", "3", "--blocker", "1", "--major", "1", "--nit", "1", "--open", "1", "--accepted", "2");
  ibni("record", "--session", prepared.sessionId, "--qa", "1", "--minor", "1", "--open", "0");
  // A pass recorded over uncommitted changes saw no single commit, so it keeps none.
  writeFileSync(path.join(prepared.worktreePath, "draft.txt"), "uncommitted\n");
  ibni("record", "--session", prepared.sessionId, "--review", "0");
  const stats = ibni("stats", "--session", prepared.sessionId);
  for (const field of IBNI_FIELDS.stats) assert.ok(hasField(stats, field), `stats shows ${field}`);
  assert.deepEqual(stats.verify.history.map((record) => record.outcome), ["fail", "fail", "pass"]);

  // The link module reads the same output the same way.
  const previousPath = process.env.MEXXI_CONFIG;
  process.env.MEXXI_CONFIG = env.MEXXI_CONFIG;
  t.after(() => { if (previousPath === undefined) delete process.env.MEXXI_CONFIG; else process.env.MEXXI_CONFIG = previousPath; });
  const link = createIbniLink({ command: [process.execPath, ibniEntry] });
  const { snapshot, ...summary } = await link.summary(control, prepared.sessionId);
  assert.deepEqual(summary, { branch: prepared.branch, prUrl: null, verify: "pass", worktreePath: prepared.worktreePath });
  // The snapshot the app draws the journey from: ibni's own record of the run, without any filesystem path.
  assert.equal(snapshot.branch, prepared.branch);
  assert.equal(snapshot.createdAt, info.createdAt);
  assert.deepEqual(snapshot.steps.map((step) => [step.step, step.outcome]).slice(0, 2), [["prepare", "succeeded"], ["verify", "failed"]]);
  assert.ok(snapshot.steps.every((step) => typeof step.endedAt === "string" && typeof step.durationMs === "number"));
  const verifiedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: prepared.worktreePath, encoding: "utf8" }).trim();
  assert.deepEqual({ ...snapshot.verify, history: snapshot.verify.history.map((entry) => entry.outcome) },
    // The pass in history was recorded by hand; ibni's own run of that commit failed, and headPassed says so.
    { attempts: 3, passed: 1, failed: 2, history: ["fail", "fail", "pass"], headSha: verifiedHead, headPassed: false });
  const counts = ({ history, ...gate }) => ({ ...gate, history: history.map(({ at, ...rest }) => (assert.equal(typeof at, "string"), rest)) });
  assert.deepEqual(counts(snapshot.review), {
    rounds: 2, findings: 3, accepted: 2,
    history: [{ findings: 3, severity: { blocker: 1, major: 1, minor: 0, nit: 1 }, open: 1, accepted: 2, headSha: verifiedHead }, { findings: 0 }],
  });
  assert.deepEqual(counts(snapshot.qa), { rounds: 1, findings: 1, history: [{ findings: 1, severity: { blocker: 0, major: 0, minor: 1, nit: 0 }, open: 0 }] });
  // stats carries the verify log's path (under the worktree root); the snapshot must not.
  assert.ok(JSON.stringify(stats.verification).includes(worktrees));
  assert.ok(!JSON.stringify(snapshot).includes(worktrees), "no path reaches the snapshot");
  // The run track reads the same answers: prepared, and the first verify (on the untouched worktree) failed here.
  const { info: liveInfo, stats: liveStats } = await link.details(control, prepared.sessionId);
  const track = runTrack(liveInfo, liveStats, { home: "/nowhere" });
  assert.deepEqual(track.steps.map((step) => [step.key, step.state]), [["prepared", "done"], ["started", "failed"], ["built", "pending"], ["checked", "pending"], ["published", "pending"], ["ci", "pending"]]);
  assert.equal(track.branch, prepared.branch);
  assert.equal(track.worktree, prepared.worktreePath);
  assert.equal((await link.findNewWorkspace(control, "1970-01-01T00:00:00.000Z", [prepared.worktreePath])), null);
  assert.equal((await link.findNewWorkspace(control, "1970-01-01T00:00:00.000Z"))?.sessionId, prepared.sessionId);
  assert.equal((await link.findNewWorkspace(control, "2999-01-01T00:00:00.000Z")), null);
});

test("a long run's snapshot keeps its workspace step when older steps are dropped", () => {
  const verify = (index) => ({ step: "verify", outcome: index % 2 ? "failed" : "succeeded", endedAt: `2026-01-01T10:${String(index).padStart(2, "0")}:00Z` });
  const steps = [{ step: "prepare", outcome: "succeeded" }, ...Array.from({ length: 70 }, (_, index) => verify(index))];
  const kept = ibniSnapshot({ branch: "agent/x" }, { steps }).steps;
  assert.equal(kept.length, 60);
  assert.deepEqual(kept[0], { step: "prepare", outcome: "succeeded" });
  assert.equal(kept.at(-1).endedAt, "2026-01-01T10:69:00Z", "the newest steps stay");
  // A short run keeps every step as it is.
  assert.equal(ibniSnapshot({}, { steps: steps.slice(0, 5) }).steps.length, 5);
});

test("the snapshot says whether ibni's latest verify run passed on its commit, without its log path", () => {
  const verification = { headSha: "b".repeat(40), passed: true, logPath: "/tmp/worktrees/x.evidence/verify.log", command: "npm run verify" };
  const { verify } = ibniSnapshot({}, { verify: { attempts: 1, passed: 1, failed: 0, history: [] }, verification });
  assert.deepEqual(verify, { attempts: 1, passed: 1, failed: 0, history: [], headSha: "b".repeat(40), headPassed: true });
});
