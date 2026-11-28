// The web app's pull-request shapes (github/models.ts) built from the board's detail.
import assert from "node:assert/strict";
import test from "node:test";
import { webPr, webPrDetail } from "../lib/web-api.mjs";

const detail = {
  repo: "my-app", number: 1, title: "Add search", url: "https://github.com/example/my-app/pull/1", state: "open", merged: false, draft: false,
  author: { login: "alex" }, branch: "agent/search", baseRef: "main", headSha: "a".repeat(40), bodyHtml: "<p>Adds search</p>",
  threads: [
    { id: 11, path: "src/a.ts", line: 3, resolved: true, outdated: false, comments: [{ id: 11, author: { login: "bob" }, createdAt: "2026-11-27T10:00:00Z", bodyHtml: "<p>nit</p>" }] },
    { id: 12, path: "src/b.ts", line: 9, resolved: false, outdated: true, comments: [{ id: 12, author: { login: "bob" }, createdAt: "2026-11-27T11:00:00Z", bodyHtml: "<p>why?</p>" }] },
  ],
  comments: [{ id: 901, author: { login: "carol" }, createdAt: "2026-11-27T10:30:00Z", bodyHtml: "<p>Looks good overall</p>" }],
  unresolvedThreads: 1, files: [{ path: "src/a.ts", additions: 5, deletions: 1 }], changedFiles: 1, additions: 5, deletions: 1,
  checks: { checks: [] }, readiness: null, closes: [], filesUrl: "https://github.com/example/my-app/pull/1/files",
};

test("a detail keeps review threads with their resolved state apart from general comments, and counts only unresolved threads", () => {
  const pr = webPrDetail(detail, null);
  assert.deepEqual(pr.threads.map((thread) => [thread.id, thread.resolved, thread.outdated]), [[11, true, false], [12, false, true]]);
  assert.deepEqual(pr.comments.map((comment) => [comment.id, comment.author]), [[901, "carol"]]);
  assert.equal(pr.unresolvedThreads, 1);
  assert.deepEqual(pr.files, [{ path: "src/a.ts", additions: 5, deletions: 1 }]);
  assert.equal(pr.changedFiles, 1);
});

test("an unknown unresolved count stays unknown on the list and the detail instead of reading as zero", () => {
  assert.equal(webPrDetail({ ...detail, unresolvedThreads: null }, null).unresolvedThreads, null);
  assert.equal(webPr({ repo: "my-app", number: 1, title: "x", url: "u", groups: [], unresolvedThreads: null }).unresolvedThreads, null);
  assert.equal(webPr({ repo: "my-app", number: 1, title: "x", url: "u", groups: [], unresolvedThreads: 2 }).unresolvedThreads, 2);
});
