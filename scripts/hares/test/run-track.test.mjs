// The six-step mexxi run track the web app shows on Now and under a session's header: read from ibni's own
// answers, and only for a session that works in an ibni workspace.
import assert from "node:assert/strict";
import test from "node:test";
import { runTrack } from "../lib/run-track.mjs";
import { createLinkIndex } from "../lib/serve.mjs";
import { openStore } from "../lib/store.mjs";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const states = (track) => track.steps.map((step) => [step.key, step.state]);
const prepared = { step: "prepare", outcome: "succeeded", endedAt: "2026-11-28T17:02:00Z", durationMs: 9000 };
const baseline = { step: "verify", outcome: "succeeded", endedAt: "2026-11-28T17:06:00Z", durationMs: 161_000 };
const info = (extra = {}) => ({ branch: "agent/work-inbox", worktreePath: "/home/me/wt/work-inbox", port: 4312, ports: { first: 4310, last: 4319 }, baseSha: BASE, prUrl: null, publishedSha: null, evidenceRecordedAt: null, setup: { passed: true }, ...extra });

// Break caught: a step read as done from the wrong fact (say, any verify counting as "built"), so the track runs ahead of ibni.
test("a run that has prepared and started green but not changed anything is on Built", () => {
  const track = runTrack(info({ verification: { headSha: BASE, passed: true, ranAt: "2026-11-28T17:06:00Z", durationMs: 161_000 } }), { steps: [prepared, baseline] }, { home: "/home/me" });
  assert.deepEqual(states(track), [["prepared", "done"], ["started", "done"], ["built", "current"], ["checked", "pending"], ["published", "pending"], ["ci", "pending"]]);
  assert.equal(track.steps[0].detail, "Worktree, ports 4310 to 4319, dependencies installed");
  assert.equal(track.steps[1].detail, "Verify passed before any change, 2m 41s");
  assert.equal(track.worktree, "~/wt/work-inbox");
  assert.equal(track.current, "built");
});

test("a change verified but with no evidence yet is being checked, and a red verify on it fails Checked", () => {
  const checking = runTrack(info({ verification: { headSha: HEAD, passed: true, ranAt: "2026-11-28T17:48:00Z" } }), { steps: [prepared, baseline, { step: "verify", outcome: "succeeded" }] });
  assert.deepEqual(states(checking).slice(2, 4), [["built", "done"], ["checked", "current"]]);
  const red = runTrack(info({ verification: { headSha: HEAD, passed: false } }), { steps: [prepared, baseline] });
  assert.deepEqual(states(red).slice(2, 4), [["built", "done"], ["checked", "failed"]]);
  assert.equal(red.current, "checked failed");
});

test("a published run with CI green is done, with its evidence commit, pull request and CI in the details", () => {
  const track = runTrack(
    info({ verification: { headSha: HEAD, passed: true }, evidenceRecordedAt: "2026-11-28T18:10:00Z", publishedSha: HEAD, prUrl: "https://github.com/me/app/pull/109" }),
    { steps: [prepared, baseline, { step: "publish", outcome: "succeeded", endedAt: "2026-11-28T18:12:00Z" }, { step: "ci-wait", outcome: "succeeded", endedAt: "2026-11-28T18:20:00Z" }], ci: { state: "green" }, review: { rounds: 1 }, qa: { rounds: 1 } },
  );
  assert.deepEqual(states(track).map(([, state]) => state), ["done", "done", "done", "done", "done", "done"]);
  assert.equal(track.evidenceCommit, "bbbbbbb");
  assert.deepEqual(track.pr, { url: "https://github.com/me/app/pull/109", number: 109 });
  assert.equal(track.steps[3].detail, "Verify passed on bbbbbbb, rendered QA, review");
  assert.equal(track.current, "done");
  assert.equal(track.steps[5].at, "2026-11-28T18:20:00Z", "CI's time is when ci-wait ended");
});

function index(t, { sessions, workspaces }) {
  const store = openStore(":memory:");
  t.after(() => store.close());
  const asked = [];
  const ibni = {
    list: async () => workspaces,
    details: async (repoPath, id) => { asked.push(id); return { info: info({ verification: { headSha: BASE, passed: true } }), stats: { steps: [prepared, baseline] } }; },
  };
  const service = { list: async () => sessions, get: async () => ({ links: {} }), on: () => () => {} };
  return { linkIndex: createLinkIndex({ sessions: service, store, approvals: { forSession: () => [] }, settings: { hares: { repositories: [{ name: "app", path: "/repo/app" }] } }, ibni }), asked };
}

// Break caught: the track shown on a session that is no mexxi run, or missing on one that is.
test("a session working in an ibni workspace gets a track, and a session anywhere else gets none", async (t) => {
  const inRun = { id: "11111111-1111-4111-8111-111111111111", repo: "app", cwd: "/wt/app/inbox/src", alive: true, status: "working" };
  const plain = { id: "22222222-2222-4222-8222-222222222222", repo: "app", cwd: "/repo/app", alive: true, status: "idle" };
  const { linkIndex, asked } = index(t, { sessions: [inRun, plain], workspaces: [{ sessionId: "ws-1", worktreePath: "/wt/app/inbox" }] });
  await linkIndex.refresh();
  assert.equal(linkIndex.runOf(inRun.id).current, "built");
  assert.equal(linkIndex.runOf(plain.id), null);
  assert.deepEqual(asked, ["ws-1"], "only the workspace holding a session's folder is read");
});
