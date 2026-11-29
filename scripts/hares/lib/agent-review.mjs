// "Ask an agent to review" (issue #87): which coding agents this machine has, the command line that starts
// mexxi's review command (irrevedi) in each, and `ibni review`, which checks the pull request's head out in a
// detached worktree of its own. ħares starts the agent there, in a new herdr pane (sessions.mjs startReview).
//
// A reviewer only ever leaves a COMMENT review: mexxi's guard enforces that in a session whose folder is an
// `ibni review` worktree, and claude also loses its edit tools here. Antigravity (agy) is no mexxi host, so the
// guard can't hold it to that, and it is never offered, installed or not.
import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { HttpError } from "./errors.mjs";

const execFileAsync = promisify(execFile);
const IBNI_TIMEOUT_MS = 120_000;

/** The review command, as each host names it: a slash command, or Codex's skill mention. */
export const REVIEW_COMMAND = "irrevedi";
// claude keeps its review read-only twice over: these tools are gone, and the guard refuses any other write.
const CLAUDE_DISALLOWED_TOOLS = "Edit,Write,MultiEdit,NotebookEdit";

/** The agents the sheet names, in its order. `host`: a mexxi host, whose guard enforces comment-only reviews. */
export const REVIEW_AGENTS = [
  { id: "claude", name: "Claude Code", bin: "claude", host: true },
  { id: "codex", name: "Codex", bin: "codex", host: true },
  { id: "opencode", name: "OpenCode", bin: "opencode", host: true, dirs: [".opencode/bin"] },
  { id: "agy", name: "Antigravity", bin: "agy", host: false },
];
export const REVIEW_AGENT_IDS = REVIEW_AGENTS.map((agent) => agent.id);
export const NOT_INSTALLED = "Not installed on this machine.";
export const NOT_A_HOST = "Not a mexxi host, so the guard can't enforce comment-only reviews.";
// Where installers put agents that a service's PATH often lacks, under the home folder.
const COMMON_DIRS = [".local/bin", ".npm-global/bin", ".bun/bin", ".volta/bin"];

/**
 * The arguments herdr starts the agent with, after its own executable: the review command with the pull request's
 * link, then the person's focus note after a blank line. The prompt starts with "/" or "$", never "-", so no
 * agent reads it as a flag.
 */
export function reviewArgs(agent, prUrl, note = "") {
  const focus = typeof note === "string" && note.trim() ? `\n\n${note.trim()}` : "";
  switch (agent) {
    case "claude":
      // The prompt goes first: --disallowedTools takes several values, so a prompt after it would become one more tool name.
      return [`/${REVIEW_COMMAND} ${prUrl}${focus}`, "--disallowedTools", CLAUDE_DISALLOWED_TOOLS];
    case "codex":
      return [`$mexxi-${REVIEW_COMMAND} ${prUrl}${focus}`];
    case "opencode":
      return ["--prompt", `/${REVIEW_COMMAND} ${prUrl}${focus}`];
    default:
      throw new HttpError(400, "That agent can't run a review from ħares.");
  }
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Where `bin` is on PATH or in the well-known folders, or null. Looks at files only: no shell, nothing runs. */
export function findExecutable(bin, { env = globalThis.process?.env ?? {}, home = os.homedir(), extraDirs = [] } = {}) {
  const fromPath = String(env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  const known = [...extraDirs, ...COMMON_DIRS].map((dir) => path.join(home, dir));
  for (const dir of [...fromPath, ...known]) {
    const candidate = path.join(dir, bin);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/** Every agent the sheet names, whether it is installed, and whether it may review; reason says why not. */
export function reviewAgents({ env, home } = {}) {
  return REVIEW_AGENTS.map(({ id, name, bin, host, dirs = [] }) => {
    const installed = findExecutable(bin, { env, home, extraDirs: dirs }) !== null;
    const reason = !host ? NOT_A_HOST : installed ? null : NOT_INSTALLED;
    return { id, name, installed, available: reason === null, reason };
  });
}

/**
 * `ibni review --pr <url>` run in the repository's checkout, without a shell: it makes (or reuses) a detached
 * worktree at the pull request's head under paths.worktreeRoot and prints where. Anything else it prints, or a
 * folder outside the worktree root, is refused.
 */
export async function runIbniReview(repoPath, prUrl, { worktreeRoot, command = ["ibni"], timeoutMs = IBNI_TIMEOUT_MS } = {}) {
  const [bin, ...prefix] = command;
  let stdout;
  try {
    ({ stdout } = await execFileAsync(bin, [...prefix, "review", "--pr", prUrl], { cwd: repoPath, timeout: timeoutMs, maxBuffer: 1 << 20 }));
  } catch (error) {
    const said = String(error?.stderr ?? "").trim().split("\n").at(-1) || error.message;
    throw new HttpError(502, `ibni couldn't check the pull request out for review: ${said}`);
  }
  return parseReviewOutput(stdout, { prUrl, worktreeRoot });
}

/** The worktree `ibni review` printed, checked against the pull request asked for and the worktree root. */
export function parseReviewOutput(text, { prUrl, worktreeRoot }) {
  let value = null;
  try {
    value = JSON.parse(String(text).slice(String(text).indexOf("{"), String(text).lastIndexOf("}") + 1));
  } catch {
    value = null;
  }
  const worktreePath = value?.worktreePath;
  const inRoot = typeof worktreePath === "string" && path.isAbsolute(worktreePath) && typeof worktreeRoot === "string"
    && path.resolve(worktreePath).startsWith(`${path.resolve(worktreeRoot)}${path.sep}`);
  if (value?.operation !== "review" || value.prUrl !== prUrl || !inRoot) {
    throw new HttpError(502, "ibni review didn't answer with a review worktree for this pull request.");
  }
  return { worktreePath: path.resolve(worktreePath), headSha: typeof value.headSha === "string" ? value.headSha : null };
}

/** What sessions.mjs uses: the agents, and the review worktree. Tests pass their own. */
export function createReviewTools({ settings, env, home } = {}) {
  return {
    agents: () => reviewAgents({ env, home }),
    checkout: (repoPath, prUrl) => runIbniReview(repoPath, prUrl, { worktreeRoot: settings?.worktreeRoot }),
  };
}
