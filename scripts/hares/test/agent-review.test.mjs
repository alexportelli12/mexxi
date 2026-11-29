// "Ask an agent to review" (issue #87): the command line each agent starts with, which agents are offered, and
// the web route that runs `ibni review` and starts the reviewer in a new herdr pane. ibni and the installed agents
// are injected; the herdr is the fake one. Each test names the break it catches.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NOT_A_HOST, NOT_INSTALLED, parseReviewOutput, reviewAgents, reviewArgs, runIbniReview } from "../lib/agent-review.mjs";
import { WRITE } from "./fake-herdr.mjs";
import { request, startHares, tempDir, waitFor } from "./helpers.mjs";

const PR_URL = "https://github.com/me/my-app/pull/7";

// Break caught: an agent gets another host's spelling of the command (Codex reads "/irrevedi" as text), claude keeps
// its edit tools, OpenCode gets the prompt as a positional it doesn't take, or the note runs into the link.
test("builds each agent's review command line, with the focus note after a blank line", () => {
  // Break caught: the prompt placed after --disallowedTools, whose list of values would swallow it, so Claude starts idle.
  assert.deepEqual(reviewArgs("claude", PR_URL), [`/irrevedi ${PR_URL}`, "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit"]);
  assert.deepEqual(reviewArgs("codex", PR_URL, "  Look at the migrations.  "), [`$mexxi-irrevedi ${PR_URL}\n\nLook at the migrations.`]);
  assert.deepEqual(reviewArgs("opencode", PR_URL, "Security first"), ["--prompt", `/irrevedi ${PR_URL}\n\nSecurity first`]);
  assert.throws(() => reviewArgs("agy", PR_URL), { status: 400 });
});

function executableIn(dir, name, mode = 0o755) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), "#!/bin/sh\n");
  chmodSync(path.join(dir, name), mode);
}

// Break caught: an agent that isn't on this machine is offered (its start fails in the pane), a well-known folder a
// service's PATH lacks is missed, a file that can't run counts as installed, or Antigravity is offered because it is
// installed although the guard can't hold it to comment-only.
test("offers only installed agents that are mexxi hosts, and says why each other one can't review", (t) => {
  const home = tempDir(t, "hares-agents-home-");
  const bin = path.join(home, "bin");
  executableIn(bin, "claude");
  executableIn(bin, "agy");
  executableIn(bin, "codex", 0o644);
  executableIn(path.join(home, ".opencode", "bin"), "opencode");
  const agents = reviewAgents({ env: { PATH: [bin, "relative/bin"].join(path.delimiter) }, home });
  assert.deepEqual(agents, [
    { id: "claude", name: "Claude Code", installed: true, available: true, reason: null },
    { id: "codex", name: "Codex", installed: false, available: false, reason: NOT_INSTALLED },
    { id: "opencode", name: "OpenCode", installed: true, available: true, reason: null },
    { id: "agy", name: "Antigravity", installed: true, available: false, reason: NOT_A_HOST },
  ]);
  const none = reviewAgents({ env: { PATH: "" }, home: tempDir(t, "hares-agents-empty-") });
  assert.deepEqual(none.map((agent) => [agent.id, agent.available, agent.reason]), [
    ["claude", false, NOT_INSTALLED], ["codex", false, NOT_INSTALLED], ["opencode", false, NOT_INSTALLED], ["agy", false, NOT_A_HOST],
  ]);
});

// Break caught: ħares starts an agent in whatever folder ibni (or something posing as it) printed: outside the
// worktree root, or a worktree of another pull request.
test("takes ibni review's worktree only for this pull request and only under the worktree root", () => {
  const root = "/tmp/hares-wt";
  const answer = (fields) => JSON.stringify({ operation: "review", worktreePath: `${root}/my-app-pr-7`, slug: "my-app-pr-7", number: 7, headSha: "a".repeat(40), prUrl: PR_URL, ...fields });
  assert.deepEqual(parseReviewOutput(answer({}), { prUrl: PR_URL, worktreeRoot: root }), { worktreePath: `${root}/my-app-pr-7`, headSha: "a".repeat(40) });
  for (const bad of [answer({ worktreePath: "/home/me/elsewhere" }), answer({ worktreePath: `${root}/../etc` }), answer({ prUrl: "https://github.com/me/my-app/pull/8" }), answer({ operation: "prepare" }), "not json"]) {
    assert.throws(() => parseReviewOutput(bad, { prUrl: PR_URL, worktreeRoot: root }), { status: 502 }, bad);
  }
});

// Break caught: ibni runs through a shell (a link with shell syntax would run), in another folder, or with other arguments.
test("runs ibni review --pr <link> in the repository's checkout, without a shell", async (t) => {
  const dir = tempDir(t, "hares-ibni-");
  const root = path.join(dir, "worktrees");
  const script = path.join(dir, "ibni.mjs");
  const seen = path.join(dir, "seen.json");
  writeFileSync(script, [
    'import { writeFileSync } from "node:fs";',
    `writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));`,
    `console.log(JSON.stringify({ operation: "review", worktreePath: ${JSON.stringify(root)} + "/wt", prUrl: process.argv[4] }));`,
  ].join("\n"));
  const odd = `${PR_URL};touch ${path.join(dir, "pwned")}`;
  const result = await runIbniReview(dir, odd, { worktreeRoot: root, command: [process.execPath, script] });
  assert.equal(result.worktreePath, path.join(root, "wt"));
  assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), { args: ["review", "--pr", odd], cwd: realpathSync(dir) });
  assert.equal(existsSync(path.join(dir, "pwned")), false);
});

const AGENTS = [
  { id: "claude", name: "Claude Code", installed: true, available: true, reason: null },
  { id: "codex", name: "Codex", installed: true, available: true, reason: null },
  { id: "opencode", name: "OpenCode", installed: false, available: false, reason: NOT_INSTALLED },
  { id: "agy", name: "Antigravity", installed: true, available: false, reason: NOT_A_HOST },
];

/** The server over the fake herdr, with this machine's agents and ibni replaced. */
async function boot(t, options = {}) {
  const worktree = tempDir(t, "hares-review-wt-");
  const checkouts = [];
  const reviewTools = {
    agents: () => AGENTS,
    checkout: async (repoPath, prUrl) => { checkouts.push({ repoPath, prUrl }); return { worktreePath: worktree, headSha: null }; },
  };
  const box = await startHares(t, { github: "me/my-app", reviewTools, ...options });
  const starts = () => box.fake.writes().filter((entry) => entry.method === WRITE.agentStart);
  const auditRows = () => box.server.store.listAudit();
  return { ...box, worktree, checkouts, starts, auditRows };
}

// Break caught: the route starts the agent in the checkout instead of the review worktree, starts Claude whatever
// was chosen, skips ibni, or isn't audited as a session start.
test("starting a review runs ibni review, then the chosen agent in a new pane in the review worktree, audited", async (t) => {
  const box = await boot(t);
  const listed = await request(box.server, "GET", "/api/agents");
  assert.deepEqual(listed.json.agents, AGENTS);
  const answer = await request(box.server, "POST", "/api/prs/my-app/7/agent-review", { body: { agent: "codex", note: "Check the error paths" } });
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  assert.deepEqual(box.checkouts, [{ repoPath: box.repo, prUrl: PR_URL }]);
  const [start] = box.starts();
  assert.equal(start.params.kind, "codex");
  assert.deepEqual(start.params.args, [`$mexxi-irrevedi ${PR_URL}\n\nCheck the error paths`]);
  const opened = box.fake.writes().find((entry) => entry.method === WRITE.workspaceCreate || entry.method === WRITE.tabCreate);
  assert.equal(opened.params.cwd, box.worktree);
  const rows = box.auditRows();
  assert.ok(rows.some((row) => row.action === "session.started" && row.target === answer.json.session.id && row.origin === "web"));
  assert.ok(rows.some((row) => row.action === "POST /api/prs/:repo/:n/agent-review" && row.outcome === "ok" && /agent review \(codex\) my-app#7/.test(row.detail)));
});

// Break caught: the server trusts the sheet, so an agent that isn't installed, or Antigravity, starts anyway.
test("an unavailable agent is refused before ibni or herdr is asked, and the refusal is audited", async (t) => {
  const box = await boot(t);
  for (const [agent, reason] of [["opencode", NOT_INSTALLED], ["agy", NOT_A_HOST]]) {
    const answer = await request(box.server, "POST", "/api/prs/my-app/7/agent-review", { body: { agent } });
    assert.equal(answer.status, 409);
    assert.ok(answer.json.error.includes(reason), answer.json.error);
  }
  const unknown = await request(box.server, "POST", "/api/prs/my-app/7/agent-review", { body: { agent: "gemini" } });
  assert.equal(unknown.status, 400);
  assert.deepEqual(box.checkouts, []);
  assert.deepEqual(box.starts(), []);
  assert.equal(box.auditRows().filter((row) => row.action === "POST /api/prs/:repo/:n/agent-review" && row.outcome === "rejected").length, 3);
  assert.ok(!box.auditRows().some((row) => row.action === "session.started"));
});

// Break caught: a repository whose actions don't include ask can still have agents posting reviews on its pull requests.
test("a review needs the repository's ask action", async (t) => {
  const box = await boot(t, { actions: ["build"] });
  const answer = await request(box.server, "POST", "/api/prs/my-app/7/agent-review", { body: { agent: "claude" } });
  assert.equal(answer.status, 400);
  assert.deepEqual(box.checkouts, []);
  assert.deepEqual(box.starts(), []);
});

// Break caught: the adapter keeps only Claude panes, so a Codex review never shows on Now, or shows with no status.
test("a review running in Codex shows on Now as a session with its status", async (t) => {
  const box = await boot(t);
  const answer = await request(box.server, "POST", "/api/prs/my-app/7/agent-review", { body: { agent: "codex" } });
  const id = answer.json.session.id;
  // The fake herdr adds every start as a Claude pane; herdr reports a Codex one as agent "codex".
  const pane = await waitFor(() => box.fake.state.agents.find((agent) => agent.pane_id === box.starts()[0].params.pane_id), { what: "the pane" });
  Object.assign(pane, { agent: "codex", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "019a0000-0000-7000-8000-000000000007" }, agent_status: "working", state_change_seq: 2 });
  await box.server.adapter.refresh();
  await box.server.sessions.sync();
  const { json } = await request(box.server, "GET", "/api/sessions");
  const row = json.sessions.find((session) => session.id === "019a0000-0000-7000-8000-000000000007");
  assert.ok(row, JSON.stringify(json.sessions.map((session) => [session.id, session.status])));
  assert.equal(row.status, "working");
  assert.equal(row.alive, true);
  assert.equal(row.startedBy, "app");
  assert.equal((await box.server.sessions.get(id, { limit: 0 })).session.agent, "codex");
});

// Break caught: an MCP client starts a review, through start_run or by reaching the session service as itself.
test("MCP can't start a review: start_run has no review action and the service refuses an MCP origin", async (t) => {
  const box = await boot(t);
  const client = new Client({ name: "hares-agent-review", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${box.server.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${box.token}` } } }));
  t.after(() => client.close());
  const refused = await client.callTool({ name: "start_run", arguments: { repo: "my-app", action: "review", pr: 7 } });
  assert.equal(refused.isError, true);
  await assert.rejects(box.server.sessions.startReview({ repo: "my-app", pr: 7, agent: "claude" }, { actor: "mcp", origin: "mcp" }), { status: 403 });
  assert.deepEqual(box.checkouts, []);
  assert.deepEqual(box.starts(), []);
  // The same call from the web app does start one, so the refusal above is about the origin.
  await box.server.sessions.startReview({ repo: "my-app", pr: 7, agent: "claude" }, { actor: "me", origin: "web" });
  assert.equal(box.starts().length, 1);
});
