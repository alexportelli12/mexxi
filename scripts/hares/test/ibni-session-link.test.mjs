// A session tied to its ibni run through its transcript (issue #89). herdr reports the folder Claude Code started
// in, usually the checkout, while `ibni prepare` puts the worktree under mexxi's worktree root and the session works
// there by full paths; so the link comes from the JSON ibni printed. The real session service over a fake herdr, a
// fixture transcript in a temporary HOME, and a fake ibni answering list, info and stats.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHerdrAdapter } from "../lib/herdr/adapter.mjs";
import { createLinkResolver } from "../lib/links.mjs";
import { createLinkIndex } from "../lib/serve.mjs";
import { createSessionService } from "../lib/sessions.mjs";
import { openStore } from "../lib/store.mjs";
import { projectSlug } from "../lib/transcript.mjs";
import { claudeAgent, startFakeHerdr } from "./fake-herdr.mjs";
import { makeRepo, makeSettings, tempDir } from "./helpers.mjs";

const FAST = { debounceMs: 5, backoff: { minMs: 5, maxMs: 20 } };
const ROOT = "/tmp/hares-test-worktrees";
const SESSION = "66666666-6666-4666-8666-666666666666";
const PLAIN = "77777777-7777-4777-8777-777777777777";
const BRANCH = "agent/fix-login";
const WORKTREE = `${ROOT}/my-app-1f/fix-login`;
const ADOPTED_WORKTREE = `${ROOT}/my-app-1f/fix-login-follow-up`;
const PULL = { number: 7, url: "https://github.com/me/my-app/pull/7", title: "Fix login", state: "OPEN" };
const prepared = { step: "prepare", outcome: "succeeded", endedAt: "2026-11-29T10:02:00Z", durationMs: 9000 };

/** What the transcript of a /wettaq run holds: started in the checkout, `ibni <command>` printing JSON, then edits in the worktree. */
function runTranscript(repo, command, printed) {
  return [
    { type: "user", cwd: repo, message: { role: "user", content: "/wettaq #12" }, timestamp: "2026-11-29T10:00:00Z" },
    { type: "assistant", cwd: repo, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_ws", name: "Bash", input: { command: `ibni ${command}`, description: "Set up the workspace" } }] } },
    { type: "user", cwd: repo, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ws", content: JSON.stringify(printed) }] }, timestamp: "2026-11-29T10:02:00Z" },
    { type: "assistant", cwd: repo, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_edit", name: "Edit", input: { file_path: `${printed.worktreePath}/src/login.mjs` } }] } },
  ];
}

/**
 * The session service and link index over one store file, as one run of the ħares server would have them. `agents`
 * are herdr's panes; every Claude pane started in the repository checkout.
 */
async function serve(t, { repo, home, file, workspaces, sessions = [SESSION] }) {
  const fake = await startFakeHerdr(t, {
    agents: sessions.map((sessionId, index) => claudeAgent({ paneId: `wT:p${index + 1}`, terminalId: `term_${index}`, sessionId, status: "working", seq: 5, cwd: repo })),
  });
  const adapter = createHerdrAdapter({ socket: fake.socket, ...FAST });
  await adapter.connect();
  const store = openStore(file);
  const settings = makeSettings({ repos: [{ name: "my-app", path: repo, actions: ["build"] }], worktreeRoot: ROOT });
  const service = createSessionService({
    adapter, store, settings, home, pendingOptions: { env: { XDG_DATA_HOME: path.join(home, "xdg") }, home },
    links: createLinkResolver({
      branchOf: async (cwd) => (cwd === repo ? "main" : workspaces.find((entry) => entry.worktreePath === cwd)?.branch ?? null),
      findPullsForBranch: async ({ branch }) => (branch === BRANCH ? [{ ...PULL, headRefName: BRANCH }] : []),
    }),
    slugFor: async () => "me/my-app", commands: ["wettaq"],
  });
  const asked = [];
  const ibni = {
    list: async () => workspaces,
    details: async (repoPath, id) => {
      asked.push(id);
      const workspace = workspaces.find((entry) => entry.sessionId === id);
      return { info: { sessionId: id, branch: workspace.branch, worktreePath: workspace.worktreePath, baseSha: "a".repeat(40), prUrl: PULL.url, state: "active" }, stats: { steps: [prepared], review: { rounds: 1, findings: 0, history: [{ findings: 0, open: 0 }] } } };
    },
  };
  const linkIndex = createLinkIndex({ sessions: service, store, approvals: { forSession: () => [] }, settings, ibni });
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    service.close();
    adapter.close();
    store.close();
  };
  t.after(stop);
  return { linkIndex, asked, stop };
}

function writeTranscript(home, repo, sessionId, entries) {
  const dir = path.join(home, ".claude", "projects", projectSlug(repo));
  mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(transcript, entries.map((entry) => JSON.stringify({ sessionId, ...entry })).join("\n") + "\n");
  return transcript;
}

// Break caught: issue #89. The track and readiness's snapshot were found only by the session's folder, which is the
// checkout, so no live session matched; and a link kept only in memory would be lost when ħares restarts.
test("a session started in the checkout that ran ibni prepare gets its track and readiness its snapshot, and both survive a restart", async (t) => {
  const repo = makeRepo(t);
  const home = tempDir(t, "hares-link-home-");
  const file = path.join(tempDir(t, "hares-link-data-"), "segwi.db");
  const workspaces = [{ sessionId: "ibni-prep", worktreePath: WORKTREE, branch: BRANCH }, { sessionId: "ibni-other", worktreePath: `${ROOT}/my-app-1f/other`, branch: "agent/other" }];
  const transcript = writeTranscript(home, repo, SESSION, runTranscript(repo, "prepare --slug fix-login", { operation: "prepare", sessionId: "ibni-prep", worktreePath: WORKTREE, branch: BRANCH }));

  const first = await serve(t, { repo, home, file, workspaces });
  await first.linkIndex.refresh();
  assert.equal(first.linkIndex.runOf(SESSION)?.branch, BRANCH);
  assert.deepEqual(first.asked, ["ibni-prep"], "only the workspace the session set up is read");
  assert.equal(first.linkIndex.sessionForPr("my-app", 7), SESSION, "the worktree's branch links the session to its pull request");
  assert.equal(first.linkIndex.sessionFacts(SESSION).snapshot?.branch, BRANCH, "readiness reads the run's snapshot");
  first.stop();

  // The restarted server can't read the transcript any more; the link comes from the store.
  rmSync(transcript);
  const second = await serve(t, { repo, home, file, workspaces });
  await second.linkIndex.refresh();
  assert.equal(second.linkIndex.runOf(SESSION)?.branch, BRANCH);
  assert.equal(second.linkIndex.sessionFacts(SESSION).snapshot?.branch, BRANCH);
});

test("a session that adopted a pull request's workspace gets that workspace's track", async (t) => {
  const repo = makeRepo(t);
  const home = tempDir(t, "hares-link-home-");
  const file = path.join(tempDir(t, "hares-link-data-"), "segwi.db");
  const workspaces = [{ sessionId: "ibni-adopted", worktreePath: ADOPTED_WORKTREE, branch: BRANCH }];
  writeTranscript(home, repo, SESSION, runTranscript(repo, "adopt --pr https://github.com/me/my-app/pull/7", { operation: "adopt", sessionId: "ibni-adopted", worktreePath: ADOPTED_WORKTREE, branch: BRANCH, pr: { state: "OPEN" } }));
  const { linkIndex, asked } = await serve(t, { repo, home, file, workspaces });
  await linkIndex.refresh();
  assert.equal(linkIndex.runOf(SESSION)?.worktree, ADOPTED_WORKTREE);
  assert.deepEqual(asked, ["ibni-adopted"]);
});

// Break caught: readiness asking the session that prepared a pull request's worktree, whose run ibni handed over
// when a follow-up session adopted it, so it finds no snapshot while the follow-up session has one.
test("after a follow-up session adopts the worktree, the pull request's session is the follow-up, with its snapshot", async (t) => {
  const repo = makeRepo(t);
  const home = tempDir(t, "hares-link-home-");
  const file = path.join(tempDir(t, "hares-link-data-"), "segwi.db");
  // ibni now lists the worktree under the follow-up's own id; the first session's id is gone.
  const workspaces = [{ sessionId: "ibni-follow-up", worktreePath: WORKTREE, branch: BRANCH }];
  writeTranscript(home, repo, SESSION, runTranscript(repo, "prepare --slug fix-login", { operation: "prepare", sessionId: "ibni-prep", worktreePath: WORKTREE, branch: BRANCH }));
  writeTranscript(home, repo, PLAIN, runTranscript(repo, "adopt --pr https://github.com/me/my-app/pull/7", { operation: "adopt", sessionId: "ibni-follow-up", worktreePath: WORKTREE, branch: BRANCH }));
  const { linkIndex } = await serve(t, { repo, home, file, workspaces, sessions: [SESSION, PLAIN] });
  await linkIndex.refresh();
  assert.equal(linkIndex.runOf(SESSION), null, "the handed-over run is not the first session's any more");
  assert.equal(linkIndex.sessionForPr("my-app", 7), PLAIN);
  assert.equal(linkIndex.sessionFacts(PLAIN).snapshot?.branch, BRANCH);
});

// Break caught: every session in the checkout shown a track, say the first workspace ibni lists, or the one a
// neighbouring session set up.
test("a session in the same checkout that set up no workspace gets no track", async (t) => {
  const repo = makeRepo(t);
  const home = tempDir(t, "hares-link-home-");
  const file = path.join(tempDir(t, "hares-link-data-"), "segwi.db");
  const workspaces = [{ sessionId: "ibni-prep", worktreePath: WORKTREE, branch: BRANCH }];
  writeTranscript(home, repo, SESSION, runTranscript(repo, "prepare --slug fix-login", { operation: "prepare", sessionId: "ibni-prep", worktreePath: WORKTREE, branch: BRANCH }));
  writeTranscript(home, repo, PLAIN, [{ type: "user", cwd: repo, message: { role: "user", content: "What does the login page do?" } }]);
  const { linkIndex } = await serve(t, { repo, home, file, workspaces, sessions: [SESSION, PLAIN] });
  await linkIndex.refresh();
  assert.notEqual(linkIndex.runOf(SESSION), null);
  assert.equal(linkIndex.runOf(PLAIN), null);
  assert.equal(linkIndex.sessionFacts(PLAIN).snapshot, null);
});
