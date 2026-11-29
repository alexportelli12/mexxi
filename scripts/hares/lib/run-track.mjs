// The six steps of a mexxi run, as the web app draws them on Now and under a session's header, read from
// ibni's own record of the run (`ibni info` and `ibni stats`), never from what the session says.
//   prepared       ibni prepare (or adopt) succeeded
//   started green  the first ibni verify, on the untouched worktree, passed
//   built          a verify ran on a commit other than the base: there is a change
//   checked        evidence was recorded for the change (verify, rendered QA and review behind it)
//   published      ibni publish pushed the branch, or a pull request is marked
//   CI green       ibni ci-wait saw CI green
// The first step not done is the current one, unless one failed. Web app only: it names the worktree.
import os from "node:os";
import { parsePullUrl } from "./github.mjs";

const short = (sha) => (typeof sha === "string" ? sha.slice(0, 7) : null);
const object = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : {});
const text = (value) => (typeof value === "string" && value ? value : null);

/** "2m 41s", "48s", "1h 05m". */
export function durationText(ms) {
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

const tilde = (dir, home) => (dir && home && (dir === home || dir.startsWith(`${home}/`)) ? `~${dir.slice(home.length)}` : dir);

/**
 * @param {unknown} infoAnswer `ibni info --session` as JSON
 * @param {unknown} statsAnswer `ibni stats --session` as JSON, or null when it couldn't be read
 * @returns {{ steps: { key: string, label: string, state: "done"|"current"|"failed"|"pending", at: string|null, detail: string|null }[],
 *   current: string, branch: string|null, worktree: string|null, port: number|null, lastVerify: { passed: boolean, at: string|null, durationMs: number|null, headSha: string|null } | null,
 *   evidenceCommit: string|null, pr: { url: string, number: number } | null, ci: string|null }}
 */
export function runTrack(infoAnswer, statsAnswer, { home = os.homedir() } = {}) {
  const info = object(infoAnswer);
  const stats = object(statsAnswer);
  const steps = Array.isArray(stats.steps) ? stats.steps.map(object) : [];
  const verification = object(info.verification ?? stats.verification);
  const baseSha = text(info.baseSha);
  const headSha = text(verification.headSha);
  const prUrl = text(info.prUrl ?? stats.prUrl);
  const prNumber = parsePullUrl(prUrl)?.number ?? null;
  const ci = object(stats.ci);
  const ok = (step) => step.outcome === "succeeded";
  const prepare = steps.findLast((step) => (step.step === "prepare" || step.step === "adopt") && ok(step));
  const firstVerify = steps.find((step) => step.step === "verify");
  const publish = steps.findLast((step) => step.step === "publish" && ok(step));
  const ports = object(info.ports);
  const changed = Boolean(headSha && baseSha && headSha !== baseSha);
  const evidenceAt = text(info.evidenceRecordedAt);
  const ciState = text(ci.state);
  // When ci-wait last ended, from the steps ibni records (a field the contract test pins).
  const ciAt = text(steps.findLast((step) => step.step === "ci-wait")?.endedAt);
  const reviews = object(stats.review).rounds ?? 0;
  const qa = object(stats.qa).rounds ?? 0;

  const track = [
    { key: "prepared", label: "Prepared", state: prepare ? "done" : "pending", at: text(prepare?.endedAt),
      detail: prepare ? ["Worktree", typeof ports.first === "number" ? `ports ${ports.first} to ${ports.last}` : null, object(info.setup).passed ? "dependencies installed" : null].filter(Boolean).join(", ") : null },
    { key: "started", label: "Started green", state: !firstVerify ? "pending" : ok(firstVerify) ? "done" : "failed", at: text(firstVerify?.endedAt),
      detail: firstVerify ? `Verify ${ok(firstVerify) ? "passed" : "failed"} before any change${typeof firstVerify.durationMs === "number" ? `, ${durationText(firstVerify.durationMs)}` : ""}` : null },
    { key: "built", label: "Built", state: changed || publish || prUrl ? "done" : "pending", at: changed ? text(verification.ranAt) : null,
      detail: changed ? `A change on ${short(headSha)}` : null },
    { key: "checked", label: "Checked",
      state: evidenceAt ? "done" : changed && verification.passed === false ? "failed" : "pending", at: evidenceAt,
      detail: evidenceAt || changed ? [`Verify ${verification.passed === false ? "failed" : "passed"} on ${short(headSha)}`, qa ? "rendered QA" : null, reviews ? "review" : null].filter(Boolean).join(", ") : null },
    { key: "published", label: "Published", state: publish || prUrl || text(info.publishedSha) ? "done" : "pending", at: text(publish?.endedAt),
      detail: prNumber ? `Branch pushed, PR #${prNumber} opened` : prUrl || publish ? "Branch pushed" : null },
    { key: "ci", label: "CI green", state: ciState === "green" ? "done" : ciState === "failed" ? "failed" : "pending", at: ciAt,
      detail: ciState === "green" ? "Every check passed" : ciState === "failed" ? "A check failed" : ciState ? `CI is ${ciState}` : null },
  ];
  if (!track.some((step) => step.state === "failed")) {
    const next = track.findIndex((step) => step.state === "pending");
    if (next >= 0) track[next].state = "current";
  }
  const failed = track.find((step) => step.state === "failed");
  const current = failed ? `${failed.label.toLowerCase()} failed` : track.find((step) => step.state === "current")?.label.toLowerCase() ?? "done";
  const verifyHistory = Array.isArray(object(stats.verify).history) ? object(stats.verify).history.map(object) : [];
  const lastVerify = headSha || verifyHistory.length ? {
    passed: verification.passed === true, at: text(verification.ranAt) ?? text(verifyHistory.at(-1)?.at), durationMs: typeof verification.durationMs === "number" ? verification.durationMs : null, headSha: short(headSha),
  } : null;
  return {
    steps: track, current,
    branch: text(info.branch), worktree: tilde(text(info.worktreePath), home), port: typeof info.port === "number" ? info.port : null,
    lastVerify, evidenceCommit: evidenceAt ? short(headSha) : null,
    pr: prUrl && prNumber ? { url: prUrl, number: prNumber } : null, ci: ciState,
  };
}
