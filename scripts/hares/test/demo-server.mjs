#!/usr/bin/env node
// A fake hares server with realistic demo data for every screen of the web app, so each can be
// looked at, photographed and driven in a browser without herdr, GitHub or a hook. It serves the
// built app and answers the API contract listed at the top of web/src/app/core/api.ts (and
// web/src/app/pages/github/github-api.ts for the GitHub screens). Nothing here touches the network.
//
//   node scripts/hares/test/demo-server.mjs [--port 4290] [--scenario waiting]
//
// Build the web app first: npm --prefix scripts/hares/web run build
//
// Scenarios, each one artboard of the design: waiting (one question), queue (three questions),
// clear (nothing needs you), offline (herdr unreachable) and permission (a command waits for a
// decision, with an always-allow rule). While it runs:
//   POST /__demo/scenario {name}   switch scenario; open pages reload
//   POST /__demo/stale             the next change to a session is refused as stale (409)
//   POST /__demo/refuse-steer      herdr refuses the next message to a session (502, in herdr's words)
//   POST /__demo/message           {sessionId} a new agent message arrives in that session's transcript
//   GET  /__demo/calls             every change the app sent, in order, with its JSON body
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { IMAGE_HOSTS } from "../lib/html-sanitize.mjs";
import { renderMarkdown } from "../lib/markdown.mjs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("../web/dist/web/browser/", import.meta.url));
// The same policy the real server sends, so a stray inline style or script fails here as it would there.
const CSP = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: ${IMAGE_HOSTS.map((host) => `https://${host}`).join(" ")}; connect-src 'self'; worker-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".json": "application/json", ".txt": "text/plain; charset=utf-8" };
export const SCENARIOS = ["waiting", "queue", "clear", "offline", "permission"];

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const SESSION_IDS = { thatsFair: ID(1), jev: ID(2), verifika: ID(3), docs: ID(4), gifts: ID(5), bump: ID(6) };
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const SCREEN = `⏺ Bash(npm run verify)
  ⎿ ✓ format     1.2s
    ✓ lint       4.8s  (oxlint)
    ✓ typecheck 21.4s
    ✓ test    2m 31s
    ✓ build     58.1s

⏺ oxlint covers the TypeScript rules, but nothing
  handles Angular templates yet.

──────────────────────────────────────────────
 ☐ Templates

How should I handle Angular template linting?

❯ 1. Keep ESLint for templates only
     oxlint handles everything else.
  2. Drop template linting for now
     Fastest. Opens a follow-up issue.
  3. Stop and write up both options
  4. Type something.
──────────────────────────────────────────────
  5. Chat about this

Enter to select, up and down to navigate, Esc to cancel`;

/** Every configured repo, in config order: the Issues and CI screens cover this same list. */
export const REPOS = ["thats-fair", "eduline-ai-shop", "mexxi", "verifika", "eduline-shopify-tools", "atlas-ops", "alexportelli", "household", "vot.mt"];

/** A small PNG drawn in memory: a light card with a title bar and rows, like a screenshot in a description. */
function screenshotPng(accent) {
  const width = 360, height = 520;
  const rows = [];
  const paint = (x, y) => {
    const inBar = (top, h, left, w) => y >= top && y < top + h && x >= left && x < left + w;
    if (inBar(24, 14, 24, 140) || inBar(48, 8, 24, 220)) return [33, 42, 50];
    if (inBar(70, 44, 24, 312)) return accent;
    for (let i = 0; i < 5; i += 1) if (inBar(130 + i * 52, 36, 24, 312)) return [226, 232, 235];
    return [246, 248, 249];
  };
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) row.set(paint(x, y), 1 + x * 3);
    rows.push(row);
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buffer) => { let c = 0xffffffff; for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const length = Buffer.alloc(4); length.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([length, body, sum]); };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const IMAGES = { "demo-before": screenshotPng([196, 205, 211]), "demo-after": screenshotPng([244, 184, 96]), "demo-sheet": screenshotPng([98, 200, 182]) };

const FENCE = "\x60\x60\x60";
const JOBS_REPLY = ["## Where the jobs page stands", "", "The list, filters and payment-link button work. Two things are left before I publish:", "",
  "1. Move the Viva call behind \x60createPaymentLink()\x60 so the bot path reuses it.", "2. Add the empty state for a day with no jobs.", "",
  FENCE + "ts src/jobs/viva.ts", "export async function createPaymentLink(job: Job) {", "  const order = await viva.orders.create({", "    amount: toCents(job.total),", "    // reference shows on the receipt", "    merchantTrns: job.ref,", "  });", "}", FENCE, "",
  "| Check | Before | Now |", "| --- | --- | --- |", "| Verify | 2 m 41 s | Green |", "| Bundle | 4.03 MB | 4.06 MB |", "",
  "> The bundle is 31 kB over its warning. I'll note it in the PR rather than block on it."].join("\n");

/** A mexxi run's track, as the server reads it from ibni (run-track.mjs), for the demo's sessions in a worktree. */
function demoRun(doneUpTo, { failed = false, pr = null, branch = "agent/work-inbox-jobs", worktree = "~/.mexxi/worktrees/eduline-shopify-tools/work-inbox-jobs" } = {}) {
  const labels = [["prepared", "Prepared", "Worktree, ports 4310 to 4319, dependencies installed"], ["started", "Started green", "Verify passed before any change, 2m 41s"], ["built", "Built", "A change on 8c1f2e0"], ["checked", "Checked", "Verify passed on 8c1f2e0, rendered QA, review"], ["published", "Published", "Branch pushed, PR #109 opened"], ["ci", "CI green", "Every check passed"]];
  const steps = labels.map(([key, label, detail], index) => ({
    key, label, at: index < doneUpTo ? minutesAgo(60 - index * 10) : null, detail: index < doneUpTo ? detail : null,
    state: index < doneUpTo ? "done" : index === doneUpTo ? (failed ? "failed" : "current") : "pending",
  }));
  return {
    steps, current: doneUpTo >= 6 ? "done" : labels[doneUpTo][1].toLowerCase(), branch, worktree, port: 4312,
    lastVerify: { passed: true, at: minutesAgo(8), durationMs: 178_000, headSha: "8c1f2e0" }, evidenceCommit: doneUpTo > 3 ? "8c1f2e0" : null, pr, ci: doneUpTo >= 6 ? "green" : null,
  };
}

function transcriptFor(key) {
  const steps = (summary, titles) => ({ kind: "steps", summary, steps: titles.map((title) => ({ title, ok: true, detail: null })) });
  const entries = {
    thatsFair: [
      { kind: "you", text: "/wettaq #147: move lint and format to oxlint and oxfmt, then pnpm" },
      { kind: "agent", text: "I measured the baseline first. Lint takes 41 seconds on CI, so I’ve swapped in oxlint for the TypeScript rules." },
      steps("Ran verify, edited 6 files, checked 23 rules", ["npm run verify", "Edit package.json", "Edit oxlint.json", "Edit .github/workflows/verify.yml"]),
      { kind: "agent", text: JOBS_REPLY },
      { kind: "agent", text: "oxlint covers the TypeScript rules, but nothing handles Angular templates yet." },
    ],
    jev: [
      { kind: "agent", text: "The view-picker needs the OpenRouter SDK before I can run the eval." },
      steps("Edited 2 files", ["Edit src/picker.ts", "Edit src/eval.ts"]),
    ],
    verifika: [
      { kind: "agent", text: "Both lint errors came from the new reporter. I fixed them, verify is green, and PR #43 is open." },
      steps("Ran verify, edited 2 files, opened PR #43", ["npm run verify", "Edit src/reporters/human.ts", "gh pr create"]),
    ],
    docs: [{ kind: "agent", text: "The docs pass is finished. Ready for a new prompt." }],
    gifts: [{ kind: "agent", text: "The gift list has two layouts and I need to know which one opens first." }],
    bump: [{ kind: "agent", text: "TypeScript 7 removes a flag the build script uses." }],
  };
  return entries[key].map((entry, index) => ({ seq: index + 1, at: minutesAgo(40 - index * 3), ...entry, ...(entry.kind === "agent" ? { html: renderMarkdown(entry.text) } : {}) }));
}

// Pull request details (review threads and general comments) come from the shared demo fixture, so the list's
// unresolved count and the detail page's threads can never disagree: the count is derived from the threads.
const FIXTURE_DETAILS = JSON.parse(readFileSync(new URL("./fixtures/demo-github.json", import.meta.url), "utf8")).details;
const agoFixture = (value) => {
  if (Array.isArray(value)) return value.map(agoFixture);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, agoFixture(inner)]));
  const ago = typeof value === "string" ? /^now-(\d+)([mhd])$/.exec(value) : null;
  return ago ? minutesAgo(Number(ago[1]) * { m: 1, h: 60, d: 1440 }[ago[2]]) : value;
};
const fixtureDetail = (repo, number) => FIXTURE_DETAILS[`${repo}/${number}`];
// Only the detail-only fields come from the fixture; the summary fields stay the list's, so the two cannot disagree.
const DETAIL_FIELDS = ["state", "changedFiles", "issue", "bodyHtml", "checkRuns", "files", "threads", "comments", "readiness", "previewUrl"];
const detailOf = ({ repo, number }) => agoFixture(Object.fromEntries(DETAIL_FIELDS.filter((key) => fixtureDetail(repo, number)?.[key] !== undefined).map((key) => [key, fixtureDetail(repo, number)[key]])));
const unresolvedIn = (repo, number) => (fixtureDetail(repo, number)?.threads ?? []).filter((thread) => !thread.resolved).length;
const link = (repo, kind, n) => `https://github.com/example/${repo}/${kind}/${n}`;

function buildState(scenario) {
  const base = (key, id, title, repo, status, line, minutes, extra = {}) => ({
    key, id, title, repo, status, alive: true, seq: 40 + Number(id.slice(-2)), terminalId: `term-${Number(id.slice(-2))}`,
    startedBy: "you", startedAt: minutesAgo(minutes + 30), lastActivityAt: minutesAgo(minutes), endedAt: null, endedBy: null, line,
    waitingOn: null, pendingCount: 0, links: { issue: null, branch: null, pr: null }, run: null, ...extra,
  });
  const thatsFair = base("thatsFair", SESSION_IDS.thatsFair, "Move lint to oxlint and oxfmt", "thats-fair", "blocked", "Asks how to handle template linting", 41, {
    waitingOn: "question", pendingCount: 1,
    links: { issue: { number: 147, url: link("thats-fair", "issues", 147), evidence: "the first prompt names #147" }, branch: { name: "agent/oxlint", evidence: "git branch in the session folder" }, pr: null },
  });
  const jev = base("jev", SESSION_IDS.jev, "Jev view-picker in shadow mode", "eduline-ai-shop", "working", "Running the eval, 12 of 40 cases done", 18, {
    links: { issue: null, branch: { name: "agent/jev-picker", evidence: "git branch in the session folder" }, pr: { number: 231, repo: "eduline-ai-shop", url: link("eduline-ai-shop", "pull", 231), evidence: "pull request whose branch is agent/jev-picker" } },
  });
  const verifika = base("verifika", SESSION_IDS.verifika, "Fix verify:ci lint errors", "verifika", "working", "Editing src/reporters/human.ts", 6, {
    links: { issue: null, branch: { name: "agent/fix-lint", evidence: "git branch in the session folder" }, pr: null },
    run: demoRun(3, { branch: "agent/fix-lint", worktree: "~/.mexxi/worktrees/verifika/fix-lint" }),
  });
  const docs = base("docs", SESSION_IDS.docs, "mexxi docs pass", "mexxi", "idle", "Ready for your next message", 120, { run: demoRun(6, { pr: { url: link("mexxi", "pull", 109), number: 109 } }) });
  const gifts = base("gifts", SESSION_IDS.gifts, "Gift list default view", "eduline-ai-shop", "blocked", "Asks which view the gift list should use", 12, { waitingOn: "question", pendingCount: 1 });
  const bump = base("bump", SESSION_IDS.bump, "Bump typescript to 7.0", "verifika", "blocked", "Asks how to handle a removed build flag", 4, { waitingOn: "question", pendingCount: 1 });
  const expectOf = (s) => ({ terminalId: s.terminalId, sessionId: s.id, status: s.status, seq: s.seq });
  const question = (id, session, asker, topic, text, options, minutes) => ({
    id, sessionId: session.id, kind: "question", asker, topic, askedAt: minutesAgo(minutes),
    items: [{ question: text, multiSelect: false, options: options.map(([label, description], index) => ({ n: index + 1, label, description })) }],
    freeText: true, chat: true, expect: expectOf(session), answerable: true, reason: null,
  });
  const q1 = question("q-templates", thatsFair, "That’s Fair", "templates", "How should I handle Angular template linting?", [
    ["Keep ESLint for templates only", "oxlint handles everything else. No rules are lost."], ["Drop template linting for now", "Fastest. Opens a follow-up issue."], ["Stop and write up both options", "The session pauses here."]], 2);
  const q2 = question("q-gifts", gifts, "Ask Eduline", "the gift list", "Which view should the gift list use by default?", [["Gift picks", "The curated view"], ["Grid", "Every product"], ["Let Jev decide per request", "Chosen by the picker"]], 1);
  const q3 = question("q-bump", bump, "verifika", "the build", "TypeScript 7 drops a flag the build uses. How should I proceed?", [["Pin TypeScript 5.9 for now", "Safe and quick"], ["Update the build script", "Uses the new flag"], ["Stop and report", "The session pauses here"]], 0);
  const permission = {
    id: "p-pnpm-add", sessionId: jev.id, kind: "permission", asker: "eduline-ai-shop", askedAt: minutesAgo(19), items: [], freeText: false, chat: false,
    permission: { tool: "Bash", verb: "run a command", exact: "pnpm add @openrouter/sdk", risk: "low", riskLabel: "Installs a package", why: "Runs in eduline-ai-shop’s workspace and can change package.json and the lockfile.", tooLong: false, always: { text: "Bash(pnpm add:*)", scope: "rule" } },
    expect: { terminalId: jev.terminalId, sessionId: jev.id, status: "blocked", seq: jev.seq }, answerable: true, reason: null,
  };
  const herdr = { connected: true, protocol: 22, panes: 13, claudeSessions: 4, lastSeenAt: minutesAgo(0) };
  const state = { sessions: [], questions: [], herdr };
  switch (scenario) {
    case "queue":
      state.sessions = [thatsFair, gifts, bump, jev];
      state.questions = [q1, q2, q3];
      break;
    case "clear":
      state.sessions = [{ ...thatsFair, status: "working", line: "Running npm run verify", waitingOn: null, pendingCount: 0, lastActivityAt: minutesAgo(44) }, jev, docs,
        // Finished: their panes are gone. Now lists them in the collapsed Finished group, never in a count.
        { ...verifika, status: "done", alive: false, startedBy: "app", line: "Finished", lastActivityAt: minutesAgo(9), endedAt: minutesAgo(9), endedBy: "gone", run: null, links: { ...verifika.links, pr: { number: 43, repo: "verifika", url: link("verifika", "pull", 43), evidence: "pull request whose branch is agent/fix-lint" } } },
        base("issue87", ID(7), "Mexxi issue #87", "mexxi", "done", "Ended", 95, { alive: false, startedBy: "app", endedAt: minutesAgo(95), endedBy: "app" }),
        base("demo4", ID(8), "#4 in mexxi-demo", "mexxi-demo", "done", "Finished", 300, { alive: false, startedBy: "app", endedAt: minutesAgo(300), endedBy: "gone" })];
      break;
    case "offline":
      state.sessions = [thatsFair, jev, verifika, docs];
      state.herdr = { connected: false, protocol: null, panes: 0, claudeSessions: 0, lastSeenAt: minutesAgo(12) };
      break;
    case "permission":
      state.sessions = [thatsFair, { ...jev, status: "blocked", line: "Asks to run pnpm add @openrouter/sdk", waitingOn: "permission", pendingCount: 1, lastActivityAt: minutesAgo(19) }, verifika, docs];
      state.sessions[0] = { ...thatsFair, status: "working", line: "Editing oxlint.json", waitingOn: null, pendingCount: 0 };
      state.questions = [permission];
      break;
    default:
      state.sessions = [thatsFair, jev, verifika, docs];
      state.questions = [q1];
  }
  return state;
}

const AUDIT = () => [
  [1, 5, "session.answer", "Answered “Keep ESLint for templates only”", "thats-fair, Move lint to oxlint and oxfmt", "answer"],
  [2, 17, "pr.merge", "Squashed and merged #231", "eduline-ai-shop", "merge"],
  [3, 29, "session.start", "Started /wettaq #152", "thats-fair, new herdr pane", "session"],
  [4, 47, "ci.rerun", "Reran failed jobs on main", "verifika, verify", "ci"],
  [5, 85, "session.end", "Ended session mexxi docs pass", "mexxi", "session"],
  [6, 24 * 60 + 40, "approval.always", "Added the rule Bash(pnpm add:*)", "eduline-ai-shop, permanent", "rule"],
  [7, 24 * 60 + 100, "pr.review", "Requested changes on #148", "thats-fair, started a session to address it", "merge"],
].map(([id, ago, action, text, where, kind]) => ({ id, at: minutesAgo(ago), actor: "alex", origin: "web", action, target: "", outcome: "ok", detail: "", text, where, kind }));

const pr = (repo, number, title, groups, extra = {}) => ({
  repo, number, title, url: link(repo, "pull", number), author: "alex", bot: false, draft: false, createdAt: minutesAgo(60 * number % 900 + 30), additions: 120, deletions: 40, groups,
  checks: ["pass", "pass", "pass", "pass"], failureNote: null, ciRunId: null, unresolvedThreads: unresolvedIn(repo, number), bump: null, docsOnly: false, headSha: `abc${number}def`, headRef: `agent/pr-${number}`, baseRef: "main", commits: 3, deployWorkflow: null, session: null, ...extra,
});
const PRS = () => [
  pr("eduline-ai-shop", 231, "Jev view-picker spike", ["review", "ready"], { session: { id: SESSION_IDS.jev, title: "Jev view-picker in shadow mode", state: "working" } }),
  pr("thats-fair", 148, "Listing duplicate detection", ["review"]),
  pr("verifika", 41, "Polish the human TUI", ["review", "failing"], { checks: ["pass", "fail", "pass", "pass"], failureNote: "verify:ci failed at lint", ciRunId: 9001 }),
  pr("thats-fair", 150, "Map pins that overlap on phones", ["review"]),
  pr("mexxi", 77, "Review the finding format", ["review"]),
  pr("verifika", 44, "Bump typescript to 7.0", ["bumps", "failing"], { bot: true, author: "dependabot", bump: "major", checks: ["pass", "fail"], failureNote: "build failed", ciRunId: 9002 }),
  pr("eduline-shopify-tools", 12, "Sync the price list nightly", ["review"]),
  pr("atlas-ops", 9, "Disk alert thresholds", ["review"]),
  pr("verifika", 43, "Fix verify:ci lint errors", ["ready"], { session: { id: SESSION_IDS.verifika, title: "Fix verify:ci lint errors", state: "done" } }),
];
const ISSUES = () => [
  ["thats-fair", 152, "Show price per m² on listing cards", ["feature"]], ["thats-fair", 149, "OG images for listings", ["launch blocker"]],
  ["thats-fair", 146, "Map pins overlap on phones", ["ux"]], ["thats-fair", 139, "Admin role audit", ["launch blocker"]],
  ["eduline-ai-shop", 88, "Gift list loads slowly", ["performance"]],
].map(([repo, number, title, labels]) => ({ repo, number, title, url: link(repo, "issues", number), labels, createdAt: minutesAgo(60 * 24 * (number % 9 + 1)), session: null }));
// Every configured repo is answered for: four have runs, three have no workflows, and GitHub couldn't read one.
const NO_WORKFLOWS = ["alexportelli", "vot.mt", "atlas-ops"];
const UNREADABLE = { household: "GitHub answered 404 for /repos/example/household." };
const CI = () => [...["thats-fair", "eduline-ai-shop", "mexxi", "verifika"].map((repo, index) => ({
  repo, status: "ok", reason: null,
  latest: { id: 5000 + index, workflow: "verify", branch: "main", status: "completed", conclusion: repo === "verifika" ? "failure" : "success", startedAt: minutesAgo(20 + index * 30), durationSeconds: 240, jobsDone: 4, jobsTotal: 4, failedJob: repo === "verifika" ? "verify" : null, failedStep: repo === "verifika" ? "lint" : null, url: link(repo, "actions/runs", 5000 + index) },
  history: Array.from({ length: 20 }, (_, i) => (repo === "verifika" && i > 16 ? "fail" : "pass")),
})), { repo: "eduline-shopify-tools", status: "ok", reason: null, latest: { id: 5100, workflow: "deploy", branch: "main", status: "in_progress", conclusion: null, startedAt: minutesAgo(2), durationSeconds: null, jobsDone: 3, jobsTotal: 5, failedJob: null, failedStep: null, url: link("eduline-shopify-tools", "actions/runs", 5100) }, history: ["pass", "pass", "fail", "pass", "running"] },
...NO_WORKFLOWS.map((repo) => ({ repo, status: "no-workflows", reason: null, latest: null, history: [] })),
...Object.entries(UNREADABLE).map(([repo, reason]) => ({ repo, status: "unavailable", reason, latest: null, history: [] }))];
const ISSUE_REPOS = () => REPOS.map((repo) => (UNREADABLE[repo] ? { repo, status: "unavailable", open: 0, reason: UNREADABLE[repo] } : { repo, status: "ok", open: ISSUES().filter((issue) => issue.repo === repo).length, reason: null }));
const issueBody = (issue) => renderMarkdown(issue.number === 146
  ? "On a phone the pins sit on top of each other near the harbour.\n\n## To reproduce\n\n1. Open the map at 390 px.\n2. Zoom to the harbour.\n3. Tap where the pins overlap: only one opens.\n\nSeen on iPhone, \x60hares 0.1.0\x60."
  : `${issue.title}.`);
const LABELS = [{ name: "bug", color: "d73a4a" }, { name: "feature", color: "a2eeef" }, { name: "documentation", color: "0075ca" }, { name: "launch blocker", color: "b60205" }];

/**
 * @param {{ port?: number, scenario?: string }} [options]
 * @returns the running server: `url`, `port`, `calls` (every change the app sent), `setScenario(name)` and `close()`
 */
export async function startDemoServer({ port = 0, scenario = "waiting" } = {}) {
  let state = buildState(scenario);
  let staleNext = false;
  let refuseSteer = false;
  let current = scenario;
  const calls = [];
  const transcripts = new Map();
  const names = new Map();
  const streams = new Set();
  let prefs = { events: { asks: true, finishes: true, mainRed: true, prReady: false, newBump: false }, quietHours: { enabled: true, start: "23:00", end: "07:00" } };
  let held = [{ id: "h1", kind: "ask", title: "Ask Eduline is asking", text: "Which view should the gift list use by default?", url: "/s/" + SESSION_IDS.gifts, createdAt: minutesAgo(380) }];
  const showHeld = () => current !== "queue" && current !== "clear";

  const keyOf = (session) => Object.entries(SESSION_IDS).find(([, id]) => id === session.id)?.[0];
  const transcriptOf = (session) => {
    if (!transcripts.has(session.id)) transcripts.set(session.id, keyOf(session) ? transcriptFor(keyOf(session)) : [{ seq: 1, at: new Date().toISOString(), kind: "agent", text: "Starting up." }]);
    return transcripts.get(session.id);
  };
  const row = ({ key, hidden, ...session }) => ({ ...session, title: names.get(session.id) ?? session.title });
  const emit = (event, data) => {
    for (const response of streams) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const touch = (session, patch) => {
    Object.assign(session, patch, { seq: session.seq + 1, lastActivityAt: new Date().toISOString() });
    emit("session", { sessionId: session.id, at: session.lastActivityAt });
  };
  const questionsOf = (id) => state.questions.filter((entry) => entry.sessionId === id);

  const send = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Security-Policy": CSP });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const readBody = (req) => new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => {
      try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({}); }
    });
  });

  /** A change is refused when the app's expect no longer matches, or when the next one was told to be stale. */
  function refusesStale(session, expect) {
    const moved = staleNext || !expect || expect.seq !== session.seq || expect.status !== session.status;
    staleNext = false;
    return moved;
  }

  async function api(req, res, url) {
    const method = req.method;
    const parts = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
    const body = method === "GET" ? {} : await readBody(req);
    if (method !== "GET" && method !== "HEAD") calls.push({ method, path: url.pathname, body });
    const [head, id, action] = parts;
    const session = head === "sessions" && id ? state.sessions.find((entry) => entry.id === id) : null;

    if (head === "health") return send(res, 200, { ok: true, version: "0.1.0", host: "atlas", herdr: state.herdr, board: { mainRed: current !== "clear" } });
    if (head === "repos" && id && action === "labels") return send(res, 200, { labels: LABELS });
    if (head === "repos") return send(res, 200, { repos: REPOS.map((name) => ({ name, path: `~/work/${name}`, github: `example/${name}`, defaultBranch: "main" })) });
    if (head === "image") {
      const name = /\/user-attachments\/assets\/([\w-]+)$/.exec(url.searchParams.get("u") ?? "")?.[1];
      if (!IMAGES[name]) return send(res, 404, { error: "No such image." });
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, max-age=600", "Content-Security-Policy": CSP });
      return res.end(IMAGES[name]);
    }
    if (head === "markdown" && method === "POST") return send(res, 200, { html: renderMarkdown(body.text ?? "") });
    // The agents an agent review can run in: two available, one missing and Antigravity, which is no mexxi host.
    if (head === "agents") return send(res, 200, { agents: [
      { id: "claude", name: "Claude Code", installed: true, available: true, reason: null },
      { id: "codex", name: "Codex", installed: true, available: true, reason: null },
      { id: "opencode", name: "OpenCode", installed: false, available: false, reason: "Not installed on this machine." },
      { id: "agy", name: "Antigravity", installed: true, available: false, reason: "Not a mexxi host, so the guard can't enforce comment-only reviews." },
    ] });
    // One owner with its own token, one on the default token and one with none, so Settings shows each state.
    if (head === "github-tokens") return send(res, 200, { owners: [
      { owner: "example", status: "default", repos: REPOS.filter((name) => !["thats-fair", "eduline-ai-shop"].includes(name)) },
      { owner: "fabbrika-malta", status: "missing", repos: ["thats-fair"] },
      { owner: "example-org", status: "own", repos: ["eduline-ai-shop"] },
    ], unknown: [] });
    if (head === "extensions") return send(res, 200, { extensions: [{ name: "atlas-ops", title: "Machine health", url: "/ext/atlas-ops/" }] });
    // A well-formed key, so the notifications screen can show its normal state; no push is ever sent.
    if (head === "push") return send(res, 200, { publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSfcBrTgg5NQ1ehtd8NYbgcp0DM1sNqYGo" });
    if (head === "audit") return send(res, 200, { audit: AUDIT() });
    if (head === "questions") return send(res, 200, { questions: state.questions });
    if (head === "notifications") {
      if (id === "held") { held = held.filter((entry) => !body.ids?.includes(entry.id)); return send(res, 200, { held }); }
      if (method === "PUT") prefs = body;
      return send(res, 200, { prefs, held: showHeld() ? held : [] });
    }
    // The GitHub lists answer from what the server last read; here that is always current.
    const github = { loading: [], asOf: null, rateLimitedUntil: null };
    if (head === "github" && id === "refresh" && method === "POST") return send(res, 200, { github });
    if (head === "prs") {
      if (!id) return send(res, 200, { prs: PRS(), github });
      const found = PRS().find((entry) => entry.repo === id && entry.number === Number(action));
      if (!found) return send(res, 404, { error: "No such pull request." });
      if (method === "POST" && url.pathname.endsWith("/agent-review")) {
        // An agent's review starts as a new session, as any start does.
        const launched = ID(100 + calls.length);
        state.sessions.unshift({ key: "started", id: launched, title: `Review PR #${found.number}`, repo: found.repo, status: "working", alive: true, seq: 1, terminalId: "term-new", startedBy: "app", startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), endedAt: null, line: "Starting up", waitingOn: null, pendingCount: 0, links: { issue: null, branch: null, pr: null } });
        return send(res, 201, { session: { id: launched } });
      }
      if (method !== "GET") return send(res, 200, { ok: true });
      return send(res, 200, { pr: { ...found, state: "open", changedFiles: 4, issue: 147, bodyHtml: "<p>Moves lint to oxlint. Closes #147.</p>", checkRuns: found.checks.map((check, index) => ({ name: `check ${index + 1}`, state: check, duration: "1m 2s", url: null })), files: [{ path: "package.json", additions: 4, deletions: 2 }], threads: [], comments: [], readiness: { ready: found.groups.includes("ready"), checks: [] }, previewUrl: null, ...detailOf(found) } });
    }
    if (head === "issues" && method === "POST" && !id) {
      const number = 200 + calls.length;
      const session = body.startSession ? { id: ID(300 + calls.length) } : undefined;
      if (session) state.sessions.unshift({ key: "started", id: session.id, title: body.title, repo: body.repo, status: "working", alive: true, seq: 1, terminalId: "term-new", startedBy: "app", startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), endedAt: null, line: "Starting up", waitingOn: null, pendingCount: 0, links: { issue: { number, url: link(body.repo, "issues", number), evidence: "the first prompt names it" }, branch: null, pr: null }, run: null });
      return send(res, 201, { issue: { number, url: link(body.repo, "issues", number) }, ...(session ? { session } : {}) });
    }
    if (head === "issues" && id && action) {
      const issue = ISSUES().find((entry) => entry.repo === id && entry.number === Number(action));
      if (!issue) return send(res, 404, { error: "No such issue." });
      if (method === "POST") return send(res, 200, { ok: true });
      const comments = issue.number === 146 ? [{ id: 1, author: "alex", createdAt: minutesAgo(2 * 1440), url: issue.url, bodyHtml: renderMarkdown("Seen again on the listing page.") }] : [];
      return send(res, 200, { issue: { ...issue, state: "open", author: "alex", bodyHtml: issueBody(issue), comments } });
    }
    if (head === "issues") return send(res, 200, { issues: ISSUES(), repos: ISSUE_REPOS(), github });
    if (head === "ci") return send(res, method === "GET" ? 200 : 200, method === "GET" ? { repos: CI(), github } : { ok: true });

    if (head === "sessions" && !id && method === "POST") {
      // A new pane: the session appears at once, working, so the screen the app opens has something to show.
      const launched = ID(100 + calls.length);
      state.sessions.unshift({ key: "started", id: launched, title: "New session", repo: body.repo ?? "", status: "working", alive: true, seq: 1, terminalId: "term-new", startedBy: "app", startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), endedAt: null, line: "Starting up", waitingOn: null, pendingCount: 0, links: { issue: null, branch: null, pr: null } });
      emit("session", { sessionId: launched, at: new Date().toISOString() });
      return send(res, 200, { session: { id: launched } });
    }
    // Finished sessions leave the list but still open by id, as the real server hides them (sessions.mjs listed).
    const finishedRow = (entry) => !entry.alive && Boolean(entry.endedBy) && !entry.hidden;
    if (head === "sessions" && id === "clear-finished" && method === "POST") {
      const removed = state.sessions.filter(finishedRow).length;
      for (const entry of state.sessions.filter(finishedRow)) entry.hidden = true;
      emit("session", { sessionId: "", at: new Date().toISOString() });
      return send(res, 200, { removed, leftoversClosed: 0 });
    }
    if (session && action === "remove" && method === "POST") {
      if (!finishedRow(session)) return send(res, 409, { error: "The session is still running; end it first." });
      session.hidden = true;
      emit("session", { sessionId: session.id, at: new Date().toISOString() });
      return send(res, 200, { id: session.id, leftoverClosed: false });
    }
    if (head === "sessions" && id && !session && !action) {
      // A launch id has no session yet: show one just starting.
      return send(res, 404, { error: "No such session." });
    }
    if (head === "sessions" && !id) return send(res, 200, { sessions: state.sessions.filter((entry) => !entry.hidden).map(row) });
    if (session && !action) {
      return send(res, 200, { session: { ...row(session), transcript: transcriptOf(session), nextSince: transcriptOf(session).length, pending: questionsOf(session.id) } });
    }
    if (session && action === "screen") return send(res, 200, { screen: { text: SCREEN, expect: { terminalId: session.terminalId, sessionId: session.id, status: session.status, seq: session.seq }, at: new Date().toISOString(), overlay: false } });
    if (session && method === "POST") {
      if (action === "rename") { names.set(session.id, String(body.title)); touch(session, {}); return send(res, 200, { session: row(session) }); }
      if (action === "resume") { touch(session, { alive: true, status: "idle", endedAt: null, endedBy: null, hidden: false, line: "Ready for your next message" }); return send(res, 200, { session: { id: session.id } }); }
      if (action === "steer" && refuseSteer) {
        refuseSteer = false;
        return send(res, 502, { error: "herdr didn't accept the message: Invalid text." });
      }
      if (refusesStale(session, body.expect)) return send(res, 409, { error: "The session changed since you looked; check it again", code: "stale" });
      if (action === "answer") {
        const asked = state.questions.find((entry) => entry.id === body.questionId && entry.sessionId === session.id);
        if (!asked) return send(res, 409, { error: "That question is no longer waiting.", code: "stale" });
        state.questions = state.questions.filter((entry) => entry !== asked);
        const first = body.answers?.[0];
        const label = first?.kind === "option" ? asked.items[0].options.find((option) => option.n === first.n)?.label : first?.text;
        transcriptOf(session).push({ seq: transcriptOf(session).length + 1, at: new Date().toISOString(), kind: "answer", text: label ?? "" });
        touch(session, { status: "working", waitingOn: null, pendingCount: questionsOf(session.id).length, line: "Working on your answer" });
        emit("question", { sessionId: session.id, id: asked.id, at: new Date().toISOString() });
        return send(res, 200, { session: row(session) });
      }
      if (action === "end") { touch(session, { alive: false, status: "done", endedAt: new Date().toISOString(), endedBy: "app", line: "Ended" }); return send(res, 200, { session: row(session) }); }
      touch(session, {});
      return send(res, 200, { session: row(session) });
    }
    if (head === "approvals" && id && method === "POST") {
      const asked = state.questions.find((entry) => entry.id === id);
      const target = asked && state.sessions.find((entry) => entry.id === asked.sessionId);
      if (!asked || !target) return send(res, 404, { error: "No such prompt." });
      if (refusesStale(target, body.expect)) return send(res, 409, { error: "The session changed since you looked; check it again", code: "stale" });
      if (body.decision === "always" && (body.confirm !== true || body.rule !== asked.permission?.always?.text)) return send(res, 400, { error: "Always allow needs the confirm step and the rule you saw." });
      state.questions = state.questions.filter((entry) => entry !== asked);
      touch(target, { status: "working", waitingOn: null, pendingCount: 0, line: "Carrying on" });
      emit("question", { sessionId: target.id, id, at: new Date().toISOString() });
      return send(res, 200, { session: row(target) });
    }
    return send(res, 404, { error: "No such endpoint." });
  }

  function serveFile(res, url) {
    let file = path.join(dist, decodeURIComponent(url.pathname));
    if (!file.startsWith(dist)) { res.writeHead(403); return res.end(); }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      // A path with a file extension that isn't there is a 404; anything else is a screen of the app.
      if (path.extname(url.pathname)) { res.writeHead(404); return res.end(); }
      file = path.join(dist, "index.html");
    }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream", "Content-Security-Policy": CSP, "Cache-Control": "no-store" });
    createReadStream(file).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://demo");
    try {
      if (url.pathname === "/api/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        res.write("retry: 1000\n\n");
        streams.add(res);
        req.on("close", () => streams.delete(res));
        return;
      }
      if (url.pathname.startsWith("/api/")) return await api(req, res, url);
      if (url.pathname === "/__demo/calls") return send(res, 200, { calls });
      if (url.pathname === "/__demo/stale") { staleNext = true; return send(res, 200, { ok: true }); }
      if (url.pathname === "/__demo/refuse-steer") { refuseSteer = true; return send(res, 200, { ok: true }); }
      if (url.pathname === "/__demo/message") {
        const { sessionId } = await readBody(req);
        const session = state.sessions.find((entry) => entry.id === sessionId);
        if (!session) return send(res, 404, { error: "No such session." });
        const list = transcriptOf(session);
        const text = `Another update, number ${list.length + 1}: the checks are running again on the new commit.`;
        list.push({ seq: list.length + 1, at: new Date().toISOString(), kind: "agent", text, html: renderMarkdown(text) });
        touch(session, {});
        emit("transcript", { sessionId: session.id, seq: list.length, at: new Date().toISOString() });
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/__demo/scenario") {
        const wanted = (await readBody(req)).name;
        if (!SCENARIOS.includes(wanted)) return send(res, 400, { error: "Unknown scenario." });
        server.setScenario(wanted);
        return send(res, 200, { ok: true });
      }
      if (url.pathname.startsWith("/ext/")) {
        res.writeHead(200, { "Content-Type": TYPES[".html"] });
        return res.end("<!doctype html><title>Machine health</title><h1>Machine health</h1>");
      }
      serveFile(res, url);
    } catch (error) {
      send(res, 500, { error: String(error?.message ?? error) });
    }
  });
  server.setScenario = (name) => {
    current = name;
    state = buildState(name);
    transcripts.clear();
    names.clear();
    emit("reset", {});
  };
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`, port: actual, calls, setScenario: server.setScenario,
    async close() {
      for (const response of streams) response.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flag = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
  const port = Number(flag("--port", 4290));
  const scenario = flag("--scenario", "waiting");
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !SCENARIOS.includes(scenario)) {
    process.stderr.write(`usage: demo-server.mjs [--port <number>] [--scenario ${SCENARIOS.join("|")}]\n`);
    process.exit(2);
  }
  const demo = await startDemoServer({ port, scenario });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void demo.close().finally(() => process.exit(0)));
  process.stdout.write(`hares demo on ${demo.url} (scenario: ${scenario})\nPress Ctrl+C to stop.\n`);
}
