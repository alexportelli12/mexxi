// The cross-repository board: grouping, issues, Actions "main red", PR detail, branch lookup and the
// cache, all through a fake fetch serving fixtures/github. GitHub is never called.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { closingIssues, createGithubBoard, summarizeChecks } from "../lib/github-board.mjs";
import { githubClient, saveGithubToken } from "../lib/github.mjs";
import { webCi, webPr } from "../lib/web-api.mjs";
import { actionsChecksRoute, tempDir } from "./helpers.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL("./fixtures/github/" + name, import.meta.url), "utf8"));
const TOKEN = "github_pat_" + "A1b2C3d4E5".repeat(8);
const REPOS = [{ name: "my-app", path: "/nonexistent/my-app", github: "example/my-app" }];

function fakeGithub({ runs = "actions-runs-main-red.json", fail = {}, workflows = 2, checks = undefined } = {}) {
  // fail["/graphql"] = a status makes GraphQL answer with it; the REST paths work as before.
  const calls = [];
  const pulls = fixture("pulls-open.json");
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetch = async (input, init) => {
    const url = new URL(input);
    calls.push({ path: url.pathname, search: url.search, method: init.method, accept: init.headers.Accept, body: init.body });
    if (fail[url.pathname]) return new Response("{}", { status: fail[url.pathname] });
    if (url.pathname === "/graphql") return json(fixture(JSON.parse(init.body).query.includes("pullRequest(number") ? "graphql-pr-1-review-threads.json" : "graphql-list-review-threads.json"));
    const p = url.pathname.replace("/repos/example/my-app", "");
    let match;
    if (p === "") return json({ default_branch: "main" });
    if (p === "/actions/workflows") return json({ total_count: workflows, workflows: [] });
    if (p === "/pulls") return json(url.searchParams.get("head") ? fixture("pulls-by-branch.json") : pulls);
    if (p === "/issues") return json(fixture("issues-open.json"));
    const actions = actionsChecksRoute(p, url, ...(checks ? [checks] : []));
    if (actions) return actions;
    if (p === "/actions/runs") return json(fixture(runs));
    if (/^\/commits\/[0-9a-f]{40}\/statuses$/.test(p)) return json([]);
    if ((match = /^\/pulls\/(\d+)\/reviews$/.exec(p))) return json(match[1] === "1" ? fixture("reviews-1.json") : match[1] === "4" ? [{ id: 1, state: "APPROVED" }] : []);
    if (p === "/pulls/1") return json(fixture("pull-1-html.json"));
    if (p === "/issues/1/comments") return json(fixture("issue-comments-1.json"));
    if (p === "/pulls/1/comments") return json(fixture("review-comments-1.json"));
    if (p === "/pulls/1/files") return fail[p] ? new Response("{}", { status: fail[p] }) : json(fixture("pull-1-files.json"));
    return new Response("{}", { status: 404 });
  };
  return { fetch, calls };
}

function boot(t, { github = fakeGithub(), readyPulls = [4], token = TOKEN, repositories = REPOS } = {}) {
  const stateDir = tempDir(t, "hares-state-");
  if (token) saveGithubToken(stateDir, token);
  const clock = { now: 1_000_000 };
  const readiness = { forPr: async ({ number }) => ({ ready: readyPulls.includes(number) }) };
  const board = createGithubBoard({ settings: { hares: { repositories } }, stateDir, fetch: github.fetch, now: () => clock.now, readiness });
  return { board, github, clock };
}
const numbers = (list) => list.map((item) => item.number);

test("open pull requests are grouped: review requested, ready, failing and bumps, with a failing bump counted as failing", async (t) => {
  const { board } = boot(t);
  const { pulls } = (await board.board()).repos[0].pulls;
  assert.deepEqual(numbers(pulls.toReview), [1]);
  assert.deepEqual(numbers(pulls.ready), [4]);
  assert.deepEqual(numbers(pulls.failing).sort(), [2, 6]);
  assert.deepEqual(numbers(pulls.bumps), [3]);
  assert.deepEqual(numbers(pulls.other), [5], "a draft is in no review group");
  assert.equal(pulls.failing.find((item) => item.number === 6).bump, true);
  assert.deepEqual(pulls.failing.find((item) => item.number === 2).checks.failing, ["verify"]);
});

test("a bump that passes is judged like any pull request: it is ready when readiness says so", async (t) => {
  const { board } = boot(t, { readyPulls: [3, 4] });
  const { pulls } = (await board.board()).repos[0].pulls;
  assert.deepEqual(numbers(pulls.ready).sort(), [3, 4]);
  assert.deepEqual(pulls.bumps, []);
});

test("nothing is ready when readiness can't be computed", async (t) => {
  const { board } = boot(t);
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const broken = createGithubBoard({ settings: { hares: { repositories: REPOS } }, stateDir, fetch: fakeGithub().fetch, readiness: { forPr: async () => { throw new Error("boom"); } } });
  const { pulls } = (await broken.board()).repos[0].pulls;
  assert.deepEqual(pulls.ready, []);
  assert.deepEqual(numbers(pulls.toReview), [1]);
  assert.ok(board);
});

test("issues exclude pull requests", async (t) => {
  const { board } = boot(t);
  const { issues } = (await board.board()).repos[0].issues;
  assert.deepEqual(numbers(issues), [12, 13]);
  assert.deepEqual(issues[0].labels, ["bug"]);
});

test("Actions: the latest verdict of each workflow on the default branch decides main red, and a feature branch's red run does not", async (t) => {
  const red = await boot(t).board.board();
  assert.deepEqual(red.mainRed, ["my-app"]);
  assert.deepEqual(red.repos[0].actions.main.failing.map((run) => run.name), ["build"]);
  assert.equal(red.repos[0].actions.runs.length, 5);
  const green = await boot(t, { github: fakeGithub({ runs: "actions-runs-main-green.json" }) }).board.board();
  assert.deepEqual(green.mainRed, []);
  assert.equal(green.repos[0].actions.main.red, false);
});

// Break caught: the repository read as /repos/owner/name/ (with the slash), which GitHub answers 404, so every
// repository's Actions failed and the CI screen said "No runs on the default branch yet" for all of them.
test("CI reads the repository at its own URL and gets the default branch's runs", async (t) => {
  const { board } = boot(t);
  const ci = webCi(await board.ci("my-app"));
  assert.equal(ci.status, "ok");
  assert.equal(ci.latest.branch, "main");
  assert.ok(ci.history.length > 0);
});

test("a repository with no workflows says so, rather than looking green or empty", async (t) => {
  const { board } = boot(t, { github: fakeGithub({ workflows: 0 }) });
  assert.equal(webCi(await board.ci("my-app")).status, "no-workflows");
});

test("the board only sends GETs to the configured repository plus read-only GraphQL queries, asks for the default branch's runs, and uses the read token", async (t) => {
  const { board, github } = boot(t);
  await board.board();
  await board.prDetail("my-app", 1);
  for (const call of github.calls.filter((entry) => entry.path !== "/graphql")) {
    assert.equal(call.method, "GET");
    assert.ok(call.path.startsWith("/repos/example/my-app"), call.path);
  }
  const graphql = github.calls.filter((entry) => entry.path === "/graphql");
  assert.equal(graphql.length, 2, "one list query per repository and one detail query");
  for (const call of graphql) assert.match(JSON.parse(call.body).query, /^query\b/);
  assert.ok(github.calls.some((call) => call.path === "/repos/example/my-app/actions/runs" && call.search === "?branch=main&per_page=20"), "runs are asked for on the default branch");
});

test("answers are cached for 30 seconds, refetched after, and fresh skips the cache", async (t) => {
  const { board, github, clock } = boot(t);
  await board.board();
  const first = github.calls.length;
  clock.now += 29_000;
  await board.board();
  assert.equal(github.calls.length, first, "inside 30 s nothing is refetched");
  await board.board({ fresh: true });
  assert.equal(github.calls.length, first * 2, "fresh refetches");
  clock.now += 31_000;
  await board.board();
  assert.equal(github.calls.length, first * 3, "after 30 s it refetches");
});

test("one failing part shows its own error and the rest of the repository still loads", async (t) => {
  const { board } = boot(t, { github: fakeGithub({ fail: { "/repos/example/my-app/issues": 500 } }) });
  const repo = (await board.board()).repos[0];
  assert.match(repo.issues.error, /GitHub answered 500 for \/repos\/example\/my-app\/issues/);
  assert.deepEqual(numbers(repo.pulls.pulls.ready), [4]);
  await assert.rejects(board.listIssues("my-app", { fresh: true }), (error) => error.status === 502);
});

test("without a GitHub token every repository shows how to set it up and GitHub is not called", async (t) => {
  const { board, github } = boot(t, { token: null });
  const [repo] = (await board.board()).repos;
  assert.match(repo.error, /^No GitHub token is stored for example\. Run hares github-token set --owner example /);
  assert.equal(github.calls.length, 0);
});

test("a repository that fails doesn't take the others down", async (t) => {
  const { board } = boot(t, { repositories: [...REPOS, { name: "other", path: "/x", github: "not a slug" }] });
  const repos = (await board.board()).repos;
  assert.equal(repos[0].error, null);
  assert.match(repos[1].error, /github setting must be owner\/name/);
});

test("pull request detail sanitizes the description, asks GitHub for HTML, and groups review comments into threads by reply chain", async (t) => {
  const { board, github } = boot(t);
  const detail = await board.prDetail("my-app", 1);
  assert.ok(!/script|steal|javascript:|evil\.example|onclick/.test(JSON.stringify(detail)), "nothing unsafe reaches the page");
  assert.match(detail.bodyHtml, /<h2>Adds search<\/h2>/);
  assert.match(detail.bodyHtml, /camo\.githubusercontent\.com\/abc/);
  assert.match(detail.bodyHtml, /<input type="checkbox" disabled checked>/);
  assert.deepEqual(detail.threads.map((thread) => [thread.id, thread.comments.map((comment) => comment.id)]), [[100, [100, 101, 102]], [200, [200]], [300, [300]]]);
  assert.equal(detail.threads[0].path, "src/search.mjs");
  assert.equal(detail.threads[2].outdated, true);
  assert.equal(detail.threads[0].outdated, false);
  assert.equal(detail.comments[0].bodyHtml, "<p>Looks good <b>overall</b></p>");
  assert.equal(detail.reviews[0].state, "CHANGES_REQUESTED");
  assert.equal(detail.checks.state, "passing");
  assert.equal(detail.filesUrl, "https://github.com/example/my-app/pull/1/files");
  for (const path of ["/pulls/1", "/issues/1/comments", "/pulls/1/comments", "/pulls/1/reviews"]) {
    const call = github.calls.find((entry) => entry.path === "/repos/example/my-app" + path);
    assert.equal(call.accept, "application/vnd.github.html+json", path);
  }
});

test("the list counts unresolved review threads from GraphQL per pull request, and says unknown (null) rather than zero for one it can't count", async (t) => {
  const { pulls } = (await boot(t).board.board()).repos[0].pulls;
  const all = Object.values(pulls).flat();
  const unresolved = (number) => all.find((item) => item.number === number).unresolvedThreads;
  assert.equal(unresolved(1), 2, "one resolved and two unresolved threads");
  assert.equal(unresolved(2), 0, "a pull request with no threads has none to address");
  assert.equal(unresolved(3), 0, "all its threads are resolved");
  assert.equal(unresolved(4), null, "GraphQL didn't list it: unknown, never an invented 0");
  assert.equal(unresolved(5), null, "more threads than one page: the count would be a floor, so unknown");
});

test("the list shows unresolved as unknown, logs it, and still loads when GraphQL fails", async (t) => {
  const logs = [];
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const github = fakeGithub({ fail: { "/graphql": 502 } });
  const board = createGithubBoard({ settings: { hares: { repositories: REPOS } }, stateDir, fetch: github.fetch, log: (line) => logs.push(line) });
  const { pulls } = (await board.board()).repos[0].pulls;
  assert.ok(Object.values(pulls).flat().length > 0, "pull requests still load");
  assert.ok(Object.values(pulls).flat().every((item) => item.unresolvedThreads === null));
  assert.match(logs.join("\n"), /example\/my-app unavailable.*GitHub answered 502 for \/graphql/);
});

test("detail puts GraphQL's resolved and outdated state on each review thread, matched by the first comment's id", async (t) => {
  const detail = await boot(t).board.prDetail("my-app", 1);
  assert.deepEqual(detail.threads.map((thread) => [thread.id, thread.resolved, thread.outdated]), [[100, true, false], [200, false, false], [300, false, true]]);
  assert.equal(detail.unresolvedThreads, 2);
});

test("detail keeps general comments apart from review threads", async (t) => {
  const detail = await boot(t).board.prDetail("my-app", 1);
  assert.deepEqual(detail.comments.map((comment) => comment.id), [900]);
  assert.ok(detail.threads.every((thread) => thread.path !== null), "no general comment is wrapped as a thread");
});

test("detail still loads when GraphQL fails: threads are unresolved, the count is unknown, and it is logged", async (t) => {
  const logs = [];
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const board = createGithubBoard({ settings: { hares: { repositories: REPOS } }, stateDir, fetch: fakeGithub({ fail: { "/graphql": 500 } }).fetch, log: (line) => logs.push(line) });
  const detail = await board.prDetail("my-app", 1);
  assert.deepEqual(detail.threads.map((thread) => thread.resolved), [false, false, false]);
  assert.equal(detail.unresolvedThreads, null);
  assert.equal(detail.threads.length, 3);
  assert.match(logs.join("\n"), /my-app#1 unavailable/);
});

test("the GraphQL door refuses a mutation or subscription before any request, and sends a query", async () => {
  const sent = [];
  const fetch = async (url, init) => { sent.push([url, init.method]); return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }); };
  const client = githubClient({ token: TOKEN, slug: "example/my-app", fetch });
  await assert.rejects(client.graphql("mutation { addStar(input: {starrableId: \"x\"}) { clientMutationId } }"), /read-only/);
  await assert.rejects(client.graphql("subscription { x }"), /read-only/);
  await assert.rejects(client.graphql("query { a } mutation { b }"), /read-only/, "a mutation behind a query is still refused");
  assert.deepEqual(sent, [], "nothing was sent");
  assert.deepEqual(await client.graphql("# threads\n{ viewer { login } }"), { ok: true });
  assert.deepEqual(await client.graphql("query($n: Int!) { x }", { n: 1 }), { ok: true });
  assert.deepEqual(sent.map(([url, method]) => [url, method]), [["https://api.github.com/graphql", "POST"], ["https://api.github.com/graphql", "POST"]]);
});

test("detail links the issues the description closes in this repository, and not one in another repository", async (t) => {
  const detail = await boot(t).board.prDetail("my-app", 1);
  assert.deepEqual(detail.closes, [
    { number: 12, url: "https://github.com/example/my-app/issues/12" },
    { number: 13, url: "https://github.com/example/my-app/issues/13" },
  ]);
  assert.deepEqual(closingIssues("Closes #1, resolves example/my-app#2, fixes other/repo#3, see #4, Fixed: #5", "example/my-app"), [1, 2, 5]);
});

test("detail passes the linked session to readiness, and a missing pull request is a 404, a bad number a 400", async (t) => {
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const seen = [];
  const board = createGithubBoard({ settings: { hares: { repositories: REPOS } }, stateDir, fetch: fakeGithub().fetch, readiness: { forPr: async (target) => { seen.push(target); return { ready: false, checks: [] }; } } });
  const detail = await board.prDetail("my-app", 1, { sessionId: "s-1" });
  assert.deepEqual(seen, [{ repo: "my-app", number: 1, sessionId: "s-1" }]);
  assert.equal(detail.readiness.ready, false);
  await assert.rejects(board.prDetail("my-app", 999), (error) => error.status === 404);
  await assert.rejects(board.prDetail("my-app", "1"), (error) => error.status === 400);
  await assert.rejects(board.prDetail("nope", 1), (error) => error.status === 404);
});

test("prForBranch matches the head branch exactly in this repository, preferring an open pull request, and ignores a fork's or a similar name", async (t) => {
  const { board } = boot(t);
  const found = await board.prForBranch("my-app", "agent/search");
  assert.equal(found.number, 19);
  assert.equal(found.state, "open");
  assert.equal(await board.prForBranch("my-app", "agent/other"), null, "no exact match: no guess");
  assert.equal(await board.prForBranch("my-app", "not a branch\n"), null);
});

test("checks come from Actions jobs and commit statuses, so a pull request's red verify job makes it failing and links its run", async (t) => {
  const { board } = boot(t);
  const failing = (await board.board()).repos[0].pulls.pulls.failing.find((item) => item.number === 2);
  assert.deepEqual(failing.checkList.map((check) => [check.name, check.conclusion]), [["verify", "failure"]]);
  assert.equal(failing.ciRunId, 9002, "rerun failed jobs needs the workflow run behind the job");
  assert.equal(webPr(failing).checksUnknown, null);
});

test("checks GitHub won't return are unknown with GitHub's answer, never passed, and never ready", async (t) => {
  const { board } = boot(t, { github: fakeGithub({ fail: { "/repos/example/my-app/actions/runs": 403 } }) });
  const { pulls } = (await board.board()).repos[0].pulls;
  const all = Object.values(pulls).flat();
  assert.ok(all.length > 0);
  for (const item of all) {
    assert.equal(item.checks.state, "unknown");
    assert.equal(item.ready, false);
    const pr = webPr(item);
    assert.deepEqual(pr.checks, []);
    assert.equal(pr.checksUnknown, "GitHub didn't return the checks: GitHub answered 403 for /repos/example/my-app/actions/runs; the token needs read-only access to Actions and commit statuses.");
  }
});

test("a pull request no check reported on has no checks, which is not unknown", async (t) => {
  const { board } = boot(t, { github: fakeGithub({ checks: {} }) });
  const item = Object.values((await board.board()).repos[0].pulls.pulls).flat().find((entry) => entry.number === 1);
  assert.equal(item.checks.state, "none");
  assert.equal(webPr(item).checksUnknown, null);
});

test("summarizeChecks reads the newest run of each check, so a green rerun clears an earlier red and a pending one is not green", () => {
  const run = (id, conclusion, status = "completed") => ({ id, name: "verify", app: { id: 1 }, status, conclusion });
  assert.equal(summarizeChecks([run(1, "failure"), run(2, "success")]).state, "passing");
  assert.equal(summarizeChecks([run(2, "failure"), run(1, "success")]).state, "failing");
  assert.equal(summarizeChecks([run(1, "success"), run(2, null, "in_progress")]).state, "pending");
  assert.equal(summarizeChecks([run(1, "cancelled")]).state, "passing", "a newer push cancels; cancelled is not red");
  assert.equal(summarizeChecks([], [{ id: 1, context: "ci/x", state: "error" }]).state, "failing");
  assert.equal(summarizeChecks([]).state, "none");
});

/** The board with linkedSession given, and GitHub's per-pull answers (mergeable, size) for #3 and #4. */
function bootLinked(t, { linked = {}, readiness }) {
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const github = fakeGithub();
  const detail = { "/repos/example/my-app/pulls/4": { mergeable: true, additions: 12, deletions: 3, commits: 2, changed_files: 1 }, "/repos/example/my-app/pulls/3": { mergeable: false } };
  const fetch = async (input, init) => {
    const found = detail[new URL(input).pathname];
    return found ? new Response(JSON.stringify(found), { status: 200 }) : github.fetch(input, init);
  };
  return createGithubBoard({ settings: { hares: { repositories: REPOS } }, stateDir, fetch, readiness, linkedSession: ({ number }) => linked[number] ?? null });
}

test("a pull request no session made is ready on GitHub's facts alone: not a draft, mergeable and every check green", async (t) => {
  const asked = [];
  const board = bootLinked(t, { readiness: { forPr: async (target) => { asked.push(target); return { ready: false }; } } });
  const { pulls } = (await board.board()).repos[0].pulls;
  assert.deepEqual(numbers(pulls.ready).sort(), [4], "mergeable and green; #1 is too, but a reviewer asked for changes");
  assert.ok(!numbers(pulls.ready).includes(3), "green but not mergeable is not ready");
  assert.ok(!numbers(pulls.ready).includes(5), "a draft is never ready");
  assert.deepEqual(asked, [], "no session made them, so the session gate is not asked");
  const four = pulls.ready.find((item) => item.number === 4);
  assert.deepEqual([four.additions, four.deletions, four.commits], [12, 3, 2]);
  assert.ok(four.groups.includes("ready"));
});

test("a pull request a session made keeps the readiness gate, asked with that session", async (t) => {
  const asked = [];
  const board = bootLinked(t, { linked: { 4: "11111111-1111-4111-8111-111111111111" }, readiness: { forPr: async (target) => { asked.push(target); return { ready: false }; } } });
  const { pulls } = (await board.board()).repos[0].pulls;
  assert.ok(!numbers(pulls.ready).includes(4), "mergeable and green is not enough once a session made it");
  assert.deepEqual(asked, [{ repo: "my-app", number: 4, sessionId: "11111111-1111-4111-8111-111111111111" }]);
});

test("every group a pull request is in is listed on it, so a failing bump shows as both", async (t) => {
  const { board } = boot(t);
  const items = Object.values((await board.board()).repos[0].pulls.pulls).flat();
  const groupsOf = (number) => items.find((item) => item.number === number).groups.sort();
  assert.deepEqual(groupsOf(6), ["bumps", "failing"]);
  assert.deepEqual(groupsOf(4), ["ready"]);
  assert.deepEqual(groupsOf(5), [], "a draft is in no group");
});

test("a pull request's detail lists its changed files, and a files error leaves the rest of the detail standing", async (t) => {
  const make = (github) => boot(t, { github }).board;
  const detail = await make(fakeGithub()).prDetail("my-app", 1);
  assert.deepEqual(detail.files, [
    { path: "src/search.ts", additions: 120, deletions: 0 },
    { path: "src/app.ts", additions: 4, deletions: 40 },
  ]);
  const broken = await make(fakeGithub({ fail: { "/pulls/1/files": 502 } })).prDetail("my-app", 1);
  assert.deepEqual(broken.files, []);
  assert.ok(broken.threads.length > 0, "comments and threads still arrive");
});

test("each owner's repositories are read with that owner's token, and an owner without one falls back to the default", async (t) => {
  const OTHER = "github_pat_" + "Z9y8X7w6V5".repeat(8);
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  saveGithubToken(stateDir, OTHER, "Fabbrika-Malta");
  const seen = [];
  const fetch = async (input, init) => {
    seen.push([new URL(input).pathname.split("/").slice(2, 4).join("/"), init.headers.Authorization]);
    return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
  };
  const repositories = [{ name: "my-app", path: "/x", github: "example/my-app" }, { name: "thats-fair", path: "/y", github: "fabbrika-malta/thats-fair" }];
  const board = createGithubBoard({ settings: { hares: { repositories } }, stateDir, fetch });
  await board.ci("my-app").catch(() => null);
  await board.ci("thats-fair").catch(() => null);
  assert.ok(seen.some(([slug, auth]) => slug === "example/my-app" && auth === `Bearer ${TOKEN}`));
  assert.ok(seen.some(([slug, auth]) => slug === "fabbrika-malta/thats-fair" && auth === `Bearer ${OTHER}`), "the owner name matches whatever its case");
  assert.ok(!seen.some(([slug, auth]) => slug === "fabbrika-malta/thats-fair" && auth === `Bearer ${TOKEN}`));
  assert.deepEqual((await board.tokenStatus()).owners, [
    { owner: "example", status: "default", repos: ["my-app"] },
    { owner: "fabbrika-malta", status: "own", repos: ["thats-fair"] },
  ]);
});

test("a repository whose owner has no token says exactly which command to run, and that the organisation may need to allow it", async (t) => {
  const repositories = [{ name: "thats-fair", path: "/y", github: "fabbrika-malta/thats-fair" }];
  const { board } = boot(t, { token: null, repositories });
  const card = (await board.board()).repos[0];
  assert.match(card.error, /^No GitHub token is stored for fabbrika-malta\. Run hares github-token set --owner fabbrika-malta /);
  assert.match(card.error, /organisation may first need to allow fine-grained tokens/);
  assert.deepEqual((await board.tokenStatus()).owners, [{ owner: "fabbrika-malta", status: "missing", repos: ["thats-fair"] }]);
});

test("GitHub's 404 for a repository read with another owner's default token names the command that fixes it", async (t) => {
  const repositories = [{ name: "thats-fair", path: "/y", github: "fabbrika-malta/thats-fair" }];
  const fetch = async () => new Response("{}", { status: 404 });
  const stateDir = tempDir(t, "hares-state-");
  saveGithubToken(stateDir, TOKEN);
  const board = createGithubBoard({ settings: { hares: { repositories } }, stateDir, fetch });
  await assert.rejects(board.ci("thats-fair"), (error) => /^GitHub answered 404 for \/repos\/fabbrika-malta\/thats-fair\. No token is stored for fabbrika-malta.*hares github-token set --owner fabbrika-malta/.test(error.message));
  saveGithubToken(stateDir, TOKEN, "fabbrika-malta");
  await assert.rejects(board.ci("thats-fair", { fresh: true }), (error) => /^GitHub answered 404 for \/repos\/fabbrika-malta\/thats-fair\.$/.test(error.message), "with its own token, GitHub's answer stands alone");
});
