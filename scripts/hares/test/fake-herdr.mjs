// A fake herdr server for tests: newline-delimited JSON on a Unix socket in a
// temp dir, answering one request per connection like the real server, and
// keeping events.subscribe connections open so a test can push events, drop
// them or send garbage. It records every request, so a test can see exactly
// what would have reached a pane.
//
// This file and lib/herdr/guard.mjs are the only ones allowed to name herdr's
// write methods (test/herdr-static.test.mjs); tests refer to them through WRITE.
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** herdr methods that type into, start, split or close something. */
export const WRITE = {
  paneSendKeys: "pane.send_keys",
  paneSendText: "pane.send_text",
  paneSendInput: "pane.send_input",
  paneClose: "pane.close",
  paneSplit: "pane.split",
  agentSendKeys: "agent.send_keys",
  agentPrompt: "agent.prompt",
  agentStart: "agent.start",
  tabCreate: "tab.create",
  workspaceCreate: "workspace.create",
  workspaceClose: "workspace.close",
};
export const WRITE_METHODS = new Set(Object.values(WRITE));

/** Polls check() until it returns a truthy value; fails with `what` after timeoutMs. */
export async function waitFor(check, { timeoutMs = 5000, intervalMs = 10, what = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * An agent.list entry for a Claude pane, as herdr 0.9.5 reports one. `name` is the name agent.start gave it, and
 * `launchPending` marks a launch herdr has not yet seen ready (a session started with a task, during its first turn).
 */
export function claudeAgent({ paneId = "wT:p1", terminalId = "term_test_1", sessionId = "11111111-1111-4111-8111-111111111111", status = "idle", seq = 100, cwd = "/tmp/hares-fake/repo", workspaceId = "wT", title = "Test session", name, launchPending = false } = {}) {
  return {
    ...(name ? { name } : {}), ...(launchPending ? { launch_pending: true } : {}),
    terminal_id: terminalId, agent: "claude", terminal_title_stripped: title, agent_status: status,
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
    workspace_id: workspaceId, tab_id: `${workspaceId}:t1`, pane_id: paneId, focused: false,
    state_change_seq: seq, cwd, foreground_cwd: cwd, revision: 1,
  };
}

/** A pane at a shell prompt with no agent in it, as session.snapshot lists one: what an agent leaves behind when it exits. */
export function shellPane({ paneId, terminalId, workspaceId = "wT" }) {
  return { pane_id: paneId, terminal_id: terminalId, workspace_id: workspaceId, tab_id: `${workspaceId}:t1`, agent_status: "unknown", focused: false, revision: 0 };
}

export async function startFakeHerdr(t, { protocol = 22, agents = [], screens = {}, explains = {}, workspaces = [], shells = [] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hares-herdr-"));
  const socket = path.join(dir, "herdr.sock");
  const state = { protocol, agents, screens, explains, workspaces, shells, nextId: 1, failures: new Map(), afterRead: new Map() };
  const requests = [];
  const timeline = [];
  const subscriptions = [];
  const connections = new Set();

  const reply = (conn, id, result) => conn.write(`${JSON.stringify({ id, result })}\n`);
  const fail = (conn, id, code, message) => conn.write(`${JSON.stringify({ id, error: { code, message } })}\n`);

  const refusal = (code, message) => ({ refusal: { code, message } });

  function answer(method, params) {
    switch (method) {
      case "ping": return { type: "pong", version: "0.9.5", protocol: state.protocol };
      case "agent.list": return { type: "agent_list", agents: structuredClone(state.agents) };
      case "session.snapshot":
        return { type: "session_snapshot", snapshot: { version: "0.9.5", protocol: state.protocol, workspaces: structuredClone(state.workspaces), tabs: [], layouts: [], agents: structuredClone(state.agents),
          // Every pane: the agents' (marked with their agent, as herdr does) and the plain shells.
          panes: [
            ...state.agents.map((agent) => ({ pane_id: agent.pane_id, terminal_id: agent.terminal_id, workspace_id: agent.workspace_id, tab_id: agent.tab_id, agent: agent.agent, agent_status: agent.agent_status })),
            ...structuredClone(state.shells),
          ] } };
      case "pane.read": {
        const agent = state.agents.find((candidate) => candidate.pane_id === params.pane_id);
        return { type: "pane_read", read: { pane_id: params.pane_id, workspace_id: agent?.workspace_id ?? "wT", tab_id: agent?.tab_id ?? "wT:t1", source: params.source, format: "text", text: state.screens[params.pane_id] ?? "", revision: 0, truncated: false } };
      }
      case "agent.explain": return { type: "agent_explain", explain: state.explains[params.target] ?? {} };
      case WRITE.paneSendKeys: case WRITE.paneSendText: case WRITE.agentSendKeys: case WRITE.workspaceClose: return { type: "ok" };
      case WRITE.paneClose:
        state.agents = state.agents.filter((agent) => agent.pane_id !== params.pane_id);
        state.shells = state.shells.filter((pane) => pane.pane_id !== params.pane_id);
        return { type: "ok" };
      case WRITE.agentPrompt: {
        // As herdr 0.9.5 answers (docs/hares.md, "What herdr accepts"): a live name or a pane id finds the agent,
        // and a launch still pending is refused whichever way it is named.
        const agent = state.agents.find((candidate) => candidate.name === params.target || candidate.pane_id === params.target);
        if (!agent) return refusal("agent_not_found", `agent target ${params.target} not found`);
        if (agent.launch_pending) return refusal("agent_not_ready", `agent ${params.target} is not an active named agent`);
        if (agent.agent_status === "blocked") return refusal("agent_blocked", `agent ${params.target} is blocked and requires interactive input`);
        return { type: "agent_prompted", agent };
      }
      case WRITE.workspaceCreate: {
        const workspaceId = `wH${100 + state.nextId++}`;
        const workspace = { workspace_id: workspaceId, label: params.label ?? "", number: 9, focused: false, pane_count: 1, tab_count: 1, active_tab_id: `${workspaceId}:t1`, agent_status: "unknown" };
        state.workspaces.push(workspace);
        return { type: "workspace_created", workspace, tab: { tab_id: `${workspaceId}:t1`, workspace_id: workspaceId }, root_pane: { pane_id: `${workspaceId}:p1`, workspace_id: workspaceId } };
      }
      case WRITE.tabCreate: {
        const tabId = `${params.workspace_id}:t${state.nextId++}`;
        return { type: "tab_created", tab: { tab_id: tabId, workspace_id: params.workspace_id }, root_pane: { pane_id: `${params.workspace_id}:p${state.nextId++}`, workspace_id: params.workspace_id } };
      }
      case WRITE.agentStart:
        return { type: "agent_started", agent: { name: params.name, pane_id: params.pane_id, agent_status: "unknown", launch_pending: true }, argv: ["claude", ...(params.args ?? [])] };
      default: return undefined;
    }
  }

  const server = net.createServer((conn) => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn));
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    let buffer = "";
    let handled = false;
    conn.on("data", (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0 || handled) return;
      handled = true;
      const message = JSON.parse(buffer.slice(0, newline));
      const { id, method, params = {} } = message;
      requests.push({ method, params });
      timeline.push(`request ${method}`);
      if (method === "events.subscribe") {
        const entry = { index: subscriptions.length, subscriptions: params.subscriptions, open: true, conn };
        subscriptions.push(entry);
        conn.on("close", () => { entry.open = false; timeline.push(`subscription ${entry.index} closed`); });
        if (state.failures.has(method)) { const { code, message: text } = state.failures.get(method); state.failures.delete(method); fail(conn, id, code, text); conn.end(); return; }
        reply(conn, id, { type: "subscription_started" });
        timeline.push(`subscription ${entry.index} started`);
        return;
      }
      if (state.failures.has(method)) {
        const { code, message: text } = state.failures.get(method);
        state.failures.delete(method);
        fail(conn, id, code, text);
      } else {
        const result = answer(method, params);
        if (result === undefined) fail(conn, id, "unknown_method", `unknown method ${method}`);
        else if (result.refusal) fail(conn, id, result.refusal.code, result.refusal.message);
        else reply(conn, id, result);
      }
      conn.end();
      // Lets a test change the world right after a read, as a pane would between two calls.
      const after = state.afterRead.get(method);
      if (after) { state.afterRead.delete(method); after(state); }
    });
  });
  await new Promise((resolve) => server.listen(socket, resolve));

  const fake = {
    socket,
    state,
    requests,
    timeline,
    subscriptions,
    /** Requests that would have changed a pane, in order. */
    writes: () => requests.filter((entry) => WRITE_METHODS.has(entry.method)),
    /**
     * The text of every steer, in order, whichever way it went: agent.prompt's text, or what a paste into the pane
     * carried between its bracketed-paste markers.
     */
    steers: () => requests.flatMap(({ method, params }) => {
      if (method === WRITE.agentPrompt) return [params.text];
      const pasted = method === WRITE.paneSendText ? /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(params.text ?? "") : null;
      return pasted ? [pasted[1]] : [];
    }),
    openSubscriptions: () => subscriptions.filter((entry) => entry.open),
    /** Push one line to every open subscription. */
    emit(line) {
      const text = typeof line === "string" ? line : JSON.stringify(line);
      for (const entry of subscriptions) if (entry.open) entry.conn.write(`${text}\n`);
    },
    /** Drop every open subscription, as herdr does to a slow subscriber or on restart. */
    dropSubscriptions() {
      for (const entry of subscriptions) if (entry.open) entry.conn.destroy();
    },
    /** The next request for this method answers {error: {code, message}}. */
    failNext(method, code, message = code) { state.failures.set(method, { code, message }); },
    /** Run fn(state) once, right after the next answer to this method. */
    afterNext(method, fn) { state.afterRead.set(method, fn); },
    async close() {
      for (const conn of connections) conn.destroy();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  t.after(() => fake.close());
  return fake;
}
