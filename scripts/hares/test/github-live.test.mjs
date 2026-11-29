// The GitHub screens' server side: lists answer from what the board holds, never waiting on GitHub, and a
// repository whose answer changed is named on the live stream so an open screen reloads it. A fake GitHub.
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import test from "node:test";
import { saveGithubToken } from "../lib/github.mjs";
import { actionsChecksRoute, request, startHares, tempDir, waitFor } from "./helpers.mjs";

const TOKEN = "github_pat_" + "A1b2C3d4E5".repeat(8);
const fixture = (name) => JSON.parse(readFileSync(new URL("./fixtures/github/" + name, import.meta.url), "utf8"));

/** GitHub for example/my-app: its open pull requests, no issues and no workflows. held, while set, holds every answer. */
function fakeGithub() {
  const state = { held: null };
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetch = async (input) => {
    await state.held;
    const url = new URL(input);
    if (url.pathname === "/graphql") return json(fixture("graphql-list-pulls.json"));
    const p = url.pathname.replace("/repos/example/my-app", "");
    if (p === "") return json({ default_branch: "main" });
    const actions = actionsChecksRoute(p, url);
    if (actions) return actions;
    if (p === "/actions/runs") return json({ workflow_runs: [] });
    if (p === "/actions/workflows") return json({ total_count: 0 });
    if (p === "/issues" || /\/statuses$/.test(p)) return json([]);
    return new Response("{}", { status: 404 });
  };
  return { state, fetch };
}

/** The live stream's events, as the app's EventSource would see them; resolves once the stream is open. */
function listen(t, server) {
  const events = [];
  let opened;
  const open = new Promise((resolve) => { opened = resolve; });
  const req = http.get({ host: "127.0.0.1", port: server.port, path: "/api/stream" }, (res) => {
    opened(events);
    res.setEncoding("utf8");
    let buffer = "";
    res.on("data", (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.+)$/m.exec(block)?.[1];
        if (name) events.push({ name, data: JSON.parse(/^data: (.+)$/m.exec(block)[1]) });
      }
    });
  });
  t.after(() => req.destroy());
  return open;
}

// Break caught: the board's changes not published, so an open screen shows old pull requests until it is reopened.
test("a repository whose GitHub answer changed is named on the live stream", async (t) => {
  const github = fakeGithub();
  const box = await startHares(t, { github: "example/my-app", githubFetch: github.fetch });
  await box.server.board.idle(); // the first read, without a token, has stored its reason
  const events = await listen(t, box.server);
  saveGithubToken(box.stateDir, TOKEN);
  const refreshed = await request(box.server, "POST", "/api/github/refresh", { body: {} });
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.json.github.loading, []);
  await waitFor(() => events.some((event) => event.name === "github"), { what: "a github event" });
  assert.equal(events.find((event) => event.name === "github").data.repo, "my-app");
  const listed = await request(box.server, "GET", "/api/prs");
  assert.ok(listed.json.prs.length > 0, "the list now has the pull requests the refresh read");
});

// Break caught: a list route awaiting GitHub again, so the screen waits on the slowest repository.
test("the pull request list answers at once while the first read is still going, and names the repository as loading", { timeout: 10_000 }, async (t) => {
  const github = fakeGithub();
  let release;
  github.state.held = new Promise((resolve) => { release = resolve; });
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const box = await startHares(t, { github: "example/my-app", githubFetch: github.fetch, stateDir });
  const first = await request(box.server, "GET", "/api/prs");
  assert.equal(first.status, 200);
  assert.deepEqual(first.json.prs, []);
  assert.deepEqual(first.json.github.loading, ["my-app"]);
  release();
  await box.server.board.idle();
  const after = await request(box.server, "GET", "/api/prs");
  assert.ok(after.json.prs.length > 0);
  assert.deepEqual(after.json.github, { loading: [], asOf: null, rateLimitedUntil: null });
});
