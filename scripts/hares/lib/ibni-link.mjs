// hares reads mexxi only through ibni's JSON. This module pins which fields it
// reads, and the contract test runs the real ibni to prove they still exist.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// The fields hares reads, per command. The contract test fails if ibni drops one. info and stats give the
// run's snapshot: the fields the run pane draws its journey from (claude/mods/run-pane/hooks/journey.ts).
export const IBNI_FIELDS = {
  prepare: ["sessionId", "worktreePath", "branch"],
  list: ["sessionId", "worktreePath", "branch", "createdAt"],
  info: ["sessionId", "worktreePath", "branch", "prUrl", "state", "createdAt",
    // The run track (run-track.mjs): the base the first verify ran on, when evidence was recorded, what was published, and the ports.
    "baseSha", "evidenceRecordedAt", "publishedSha", "port", "ports"],
  stats: [
    "verify.history", "verify.history.0.at", "verify.attempts", "verify.passed", "verify.failed",
    "steps.0.step", "steps.0.outcome", "steps.0.durationMs", "steps.0.endedAt",
    "review.rounds", "review.findings", "review.accepted", "qa.rounds", "qa.findings",
    // Each review and QA pass, with the grade and open counts of decision 0024 (the get_run snapshot).
    ...["review", "qa"].flatMap((gate) => [
      `${gate}.history.0.at`, `${gate}.history.0.findings`, `${gate}.history.0.open`,
      `${gate}.history.0.severity.blocker`, `${gate}.history.0.severity.major`, `${gate}.history.0.severity.minor`, `${gate}.history.0.severity.nit`,
    ]),
    "review.history.0.accepted",
    // The commit a review pass looked at, which readiness compares with the pull request's head.
    "review.history.0.headSha",
    // The commit the latest ibni verify run checked, and whether it passed.
    "verification.headSha", "verification.passed",
    // ci-wait's verdict, for the track's last step.
    "ci.state",
  ],
};

const STEPS_KEPT = 60;
const object = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : null);
const text = (value) => (typeof value === "string" ? value : undefined);
const count = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

// The journey reads "Workspace ready" from the prepare or adopt step, so a long run keeps its latest one
// when older steps are dropped.
const SETS_UP = new Set(["prepare", "adopt"]);
function keptSteps(steps) {
  if (steps.length <= STEPS_KEPT) return steps;
  const setUp = steps.findLast((step) => SETS_UP.has(step.step) && step.outcome === "succeeded");
  const recent = steps.slice(-STEPS_KEPT);
  return setUp && !recent.includes(setUp) ? [setUp, ...recent.slice(1)] : recent;
}

/**
 * The run's snapshot from `ibni info` and `ibni stats` (stats wins where both carry a field, as in the run pane):
 * only the IBNI_FIELDS above, in ibni's own shape, so the app reads it with the run pane's own snapshotFrom. No
 * filesystem path: the snapshot is shown in the app and over MCP.
 */
export function ibniSnapshot(info, stats) {
  const merged = { ...object(info), ...object(stats) };
  const verify = object(merged.verify);
  const review = object(merged.review);
  const qa = object(merged.qa);
  // The commit ibni's latest verify run checked and whether it passed; never the run's log path or command.
  const verification = object(merged.verification);
  const verifiedHead = text(verification?.headSha);
  return {
    branch: text(merged.branch), state: text(merged.state), prUrl: text(merged.prUrl) ?? null, createdAt: text(merged.createdAt),
    steps: keptSteps(Array.isArray(merged.steps) ? merged.steps.map(object).filter(Boolean) : []).map((step) => ({
      step: String(step.step ?? "?"), outcome: String(step.outcome ?? "?"),
      ...(typeof step.durationMs === "number" ? { durationMs: step.durationMs } : {}), ...(text(step.endedAt) ? { endedAt: step.endedAt } : {}),
    })),
    ...(verify ? {
      verify: {
        attempts: count(verify.attempts), passed: count(verify.passed), failed: count(verify.failed),
        history: (Array.isArray(verify.history) ? verify.history : []).map(object).filter(Boolean).map((entry) => ({ outcome: String(entry.outcome ?? "?"), ...(text(entry.at) ? { at: entry.at } : {}) })),
        ...(verifiedHead ? { headSha: verifiedHead, headPassed: verification.passed === true } : {}),
      },
    } : {}),
    ...(review ? { review: { ...passes(review), ...(typeof review.accepted === "number" ? { accepted: count(review.accepted) } : {}) } } : {}),
    ...(qa ? { qa: passes(qa) } : {}),
  };
}

// The four finding grades of decision 0024, as `ibni record` stores them. A copy on purpose: hares reads ibni
// only through its JSON, and the contract test fails if the two lists drift apart.
const SEVERITIES = ["blocker", "major", "minor", "nit"];
const optionalCount = (name, value) => (typeof value === "number" && Number.isFinite(value) ? { [name]: value } : {});

/** A review or QA gate: its totals and each pass, counts only. A count the pass didn't record stays absent. */
function passes(gate) {
  return {
    rounds: count(gate.rounds), findings: count(gate.findings),
    history: (Array.isArray(gate.history) ? gate.history : []).map(object).filter(Boolean).map((entry) => {
      const severity = object(entry.severity);
      return {
        ...(text(entry.at) ? { at: entry.at } : {}), findings: count(entry.findings),
        ...(severity ? { severity: Object.fromEntries(SEVERITIES.map((name) => [name, count(severity[name])])) } : {}),
        ...optionalCount("open", entry.open), ...optionalCount("accepted", entry.accepted),
        ...(typeof entry.headSha === "string" && /^[0-9a-f]{40}$/.test(entry.headSha) ? { headSha: entry.headSha } : {}),
      };
    }),
  };
}

/** The commands whose JSON names the workspace a session goes on to work in. */
const SETS_UP_WORKSPACE = new Set(["prepare", "adopt"]);

/** The JSON object that opens at `start`, read to its matching brace (braces inside strings don't count), or null. */
function objectAt(text, start) {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, index + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * The workspace `ibni prepare` or `ibni adopt` printed, from the text of a tool result, or null. The result may
 * wrap ibni's JSON in other text (a script's log lines, a shell's notices), so each object in it is tried in turn.
 * An adopt of a merged pull request names no workspace and links nothing.
 */
export function parseWorkspaceOutput(text, worktreeRoot) {
  const source = String(text ?? "");
  // Most results carry no such JSON; this saves trying every brace in a long one.
  if (typeof worktreeRoot !== "string" || !worktreeRoot || !/"operation"\s*:\s*"(?:prepare|adopt)"/.test(source)) return null;
  for (let start = source.indexOf("{"); start !== -1; start = source.indexOf("{", start + 1)) {
    const value = objectAt(source, start);
    if (!value || !SETS_UP_WORKSPACE.has(value.operation)) continue;
    const { operation, sessionId, worktreePath, branch } = value;
    if (typeof sessionId !== "string" || !sessionId || typeof worktreePath !== "string" || typeof branch !== "string") continue;
    // A path outside the worktree root is not one hares should work with.
    if (!path.resolve(worktreePath).startsWith(`${path.resolve(worktreeRoot)}${path.sep}`)) continue;
    return { operation, sessionId, worktreePath, branch };
  }
  return null;
}

/** @param {{ command?: string[], timeoutMs?: number }} [options] `command` lets the contract test run the repo's own ibni. */
export function createIbniLink({ command = ["ibni"], timeoutMs = 20_000 } = {}) {
  async function run(repoPath, args) {
    const [bin, ...prefix] = command;
    const { stdout } = await execFileAsync(bin, [...prefix, ...args], { cwd: repoPath, timeout: timeoutMs, maxBuffer: 4 << 20 });
    return JSON.parse(stdout);
  }
  return {
    async list(repoPath) {
      return (await run(repoPath, ["list"])).workspaces ?? [];
    },
    /** A workspace created at or after `sinceIso` whose worktree no other run already uses. */
    async findNewWorkspace(repoPath, sinceIso, excludePaths = []) {
      const workspaces = await this.list(repoPath);
      return workspaces.find((entry) => entry.createdAt >= sinceIso && !excludePaths.includes(entry.worktreePath)) ?? null;
    },
    /**
     * @returns {Promise<{ branch: string, prUrl: string|null, verify: "pass"|"fail"|null, worktreePath: string,
     *   snapshot: ReturnType<typeof ibniSnapshot> }>}
     */
    /** ibni's own answers for one workspace, unchanged: `info`, and `stats` or null when it has none yet. */
    async details(repoPath, sessionId) {
      const info = await run(repoPath, ["info", "--session", sessionId]);
      let stats = null;
      try {
        stats = await run(repoPath, ["stats", "--session", sessionId]);
      } catch {
        // No stats yet is the same as no verify result.
      }
      return { info, stats };
    },
    async summary(repoPath, sessionId) {
      const { info, stats } = await this.details(repoPath, sessionId);
      const verify = stats?.verify?.history?.at(-1)?.outcome ?? null;
      return {
        branch: info.branch, prUrl: info.prUrl ?? null, verify: verify === "pass" || verify === "fail" ? verify : null, worktreePath: info.worktreePath,
        snapshot: ibniSnapshot(info, stats),
      };
    },
  };
}
