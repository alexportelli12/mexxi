#!/usr/bin/env node
// ibni's entry point: argument parsing, help and dispatch. Each subcommand lives
// in commands/, and the Git, locking, metadata and config helpers they share in lib/.
import { pathToFileURL } from "node:url";
import { adoptWorkspace } from "./commands/adopt.mjs";
import { CI_DONE_STATES, DEFAULT_CI_TIMEOUT_MINUTES, waitForCi } from "./commands/ci-wait.mjs";
import { cleanupWorkspaces } from "./commands/cleanup.mjs";
import { workspaceInfo } from "./commands/info.mjs";
import { listWorkspaces } from "./commands/list.mjs";
import { markPullRequest } from "./commands/mark-pr.mjs";
import { prepareWorkspace } from "./commands/prepare.mjs";
import { publishMedia } from "./commands/publish-media.mjs";
import { publishTour } from "./commands/publish-tour.mjs";
import { publishWorkspace } from "./commands/publish.mjs";
import { recordGate } from "./commands/record.mjs";
import { recordEvidence } from "./commands/record-evidence.mjs";
import { reviewWorkspace } from "./commands/review.mjs";
import { setupWorkspace } from "./commands/setup.mjs";
import { workspaceStats } from "./commands/stats.mjs";
import { synchronizeWorkspace } from "./commands/sync.mjs";
import { verifyWorkspace } from "./commands/verify.mjs";
import { WorkspaceError } from "./lib/errors.mjs";
import { MEDIA_EXTENSIONS } from "./lib/media.mjs";
import { LIMITS, MAX_TOUR_BYTES } from "./lib/tour.mjs";
import { recordStep } from "./lib/timings.mjs";

export {
  adoptWorkspace,
  waitForCi,
  cleanupWorkspaces,
  listWorkspaces,
  markPullRequest,
  prepareWorkspace,
  publishMedia,
  publishTour,
  publishWorkspace,
  recordEvidence,
  recordGate,
  reviewWorkspace,
  setupWorkspace,
  synchronizeWorkspace,
  verifyWorkspace,
  workspaceInfo,
  workspaceStats,
};

const SESSION_LOOKUP = "The session's workspace is found from its metadata, so this runs from any directory, including the session's evidenceDir.";

// The registry is the CLI: dispatch, help and the help test all read it, so a
// subcommand cannot exist without a usage line or a `why`, the problem it
// solves, which its help and the docs both show. Lifecycle steps (`timed`) are
// recorded with start, end and outcome in the session's metadata for `stats`.
// A command with `failed` exits 1 when its JSON reports a failure, so a
// background run's exit status alone says whether it passed.
export const COMMANDS = {
  prepare: {
    usage: "ibni prepare --slug <name> [--prefix <prefix>]",
    summary: "Create an isolated worktree and branch for a new task.",
    why: "An agent working in your checkout trips over your own work and over other tasks, so each task starts in its own worktree.",
    details: [
      "Run from the repository's clean primary checkout on its default branch. Fast-forwards it,",
      "sweeps retained workspaces as ibni cleanup --dry-run false would (merged pull requests, and idle ones",
      "past workflow.pruneAfterDays), reporting each removal's reason, then creates a locked",
      "worktree, its evidenceDir and a free block of ports (workflow.ports in config.json), chosen under",
      "a machine-wide lock so no two workspaces in any repository share one. port is the block's first;",
      "portEnv is what setup and verify get: PORT, MEXXI_PORT_0..<blockSize-1>, and the variables",
      "workflow.portVariables maps for this repository.",
      "verifyCommand is the repository's verify command: verify in its committed .mexxi.json,",
      "or npm run verify when that names none.",
      "Then installs dependencies in the new worktree, without holding the repository lock: setup in",
      ".mexxi.json, or the root lockfile's own install (package-lock.json: npm ci --prefer-offline",
      "--no-audit --no-fund; pnpm-lock.yaml: pnpm install --frozen-lockfile --prefer-offline). With",
      "neither, or more than one lockfile, setup.ran is false and setup.reason says why. Without a setup,",
      "setup.warning names lockfiles below the root that the install leaves out. The log goes",
      "to evidenceDir/setup.log. A failed setup rolls the new workspace back and prints the log's end.",
      "After setup it copies the caches the control checkout has (.next/cache, *.tsbuildinfo, .eslintcache,",
      "node_modules/.vite/vitest; gitignored only, never over an existing path) and reports them as warmCaches.",
      "If .mexxi.json names a ciCheck (the CI run of its full verify command) and that",
      "check succeeded on exactly the base commit, baseline.reused is true and baseline cites the",
      "run, so the local baseline verify can be skipped; otherwise baseline says why it runs.",
      "forge is github or gitlab, from the push remote's host, forge.hosts in config.json or",
      "\"forge\" in .mexxi.json; null when none is known, and forgeReason then says why.",
      "The workspace gets a runId, kept across adopt, that names the run in the run log.",
      "Prints sessionId, worktreePath, branch, baseSha, forge, evidenceDir, port, ports, portEnv, verifyCommand, baseline, setup, warmCaches, provisionedEnv and cleanup.",
    ],
    options: {
      slug: "Short task name for the branch and worktree folder.",
      prefix: "Branch prefix; defaults to workflow.branchPrefix in config.json.",
    },
    timed: true,
    run: (options) => prepareWorkspace({ slug: options.slug, prefix: options.prefix }),
  },
  setup: {
    usage: "ibni setup --session <id>",
    summary: "Install the session's dependencies in its worktree.",
    why: "Each worktree needs its own dependencies, installed exactly as the repository pins them, before its checks can run.",
    details: [
      "When adopt reports dependencies.current false, or after a commit changes a lockfile. Resolves",
      "the command as prepare does: setup in the default branch's .mexxi.json, else the lockfile at HEAD. Never",
      "reinstalls on its own. The lock is not held during the install, which gets the workspace's",
      "portEnv, and waits for a run slot and runs in a scope like verify. Writes evidenceDir/setup.log",
      "and prints setup (ran, command, source, passed, exitCode, durationMs, queuedMs, logPath, and logTail",
      "when it failed). Exits 1 when the install fails.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    timed: true,
    failed: (result) => result.setup.ran && !result.setup.passed,
    run: (options) => setupWorkspace({ sessionId: options.session }),
  },
  verify: {
    usage: "ibni verify --session <id>",
    summary: "Run the repository's verify command on the committed tree and record the result.",
    why: "A push should carry only code that passed the repository's checks, so ibni runs them itself rather than taking the agent's word.",
    details: [
      "Runs the session's verifyCommand from the worktree root and refuses on a dirty tree, so the",
      "result belongs to one committed tree. Before the first commit the tree is baseSha's, so this is",
      "the baseline run; when prepare reported baseline.reused, that CI run is recorded instead",
      "(reused) and nothing runs. The command gets the workspace's portEnv, and ibni refuses to start it",
      "while any port of the block is bound, so a test server never fails half-way on a taken port; the",
      "refusal names what holds each port (from ss, or lsof where ss cannot see it), as holders [{port, pid,",
      "command}], or null with the reason when neither can say.",
      "At most workflow.verifySlots setup and verify runs go at once on this machine, in any repository;",
      "the rest wait for a free slot, listed in <worktreeRoot>/.ibni/slots/queue, and report it as queuedMs.",
      "Where systemd-run --user works, the run is a transient scope (workflow.scope: CPUWeight, MemoryMax);",
      "stopping it afterwards ends any server or browser the command left, and resources records the",
      "scope's peak memory and CPU time. Elsewhere it is a plain child, and scopeReason says why.",
      "The output goes to evidenceDir/verify-<tree>.log, never to stdout,",
      "and the lock is held only to check and record, so it is safe to run in the background.",
      "When the default branch has no verify command at all (no verify in .mexxi.json, no verify",
      "script in package.json), the one this branch's .mexxi.json names runs instead, and",
      "commandSource is branch; a branch never replaces a gate the default branch already has.",
      "Records verification (treeSha, headSha, passed, exitCode, durationMs, queuedMs, scope, resources, logPath, ranAt) and a",
      "verify entry for stats. A commit or edit while it runs leaves the result unrecorded.",
      "Prints one line of JSON at the end, with logTail when it failed; exits 1 unless it passed and was recorded.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    timed: true,
    failed: (result) => !result.passed || !result.recorded,
    run: (options) => verifyWorkspace({ sessionId: options.session }),
  },
  sync: {
    usage: "ibni sync --session <id>",
    summary: "Integrate the latest default branch into the session's branch.",
    why: "The default branch moves on while a task runs, so the task's branch has to catch up without losing work; on a conflict it stops and changes nothing.",
    details: [
      "Rebases unpublished work, merges into published work, and aborts cleanly on conflict.",
      "requiresRevalidation is true only when the integration changed the tree; when it brought in nothing,",
      "or only what the branch already held, the last verify and evidence still hold.",
      "For a stacked pull request (its base is another task's branch): once that branch's pull request has",
      "merged, or the branch is gone, the merge of the default branch above is what takes the lower changes in,",
      "never a rebase or force push; once that merge is on the remote, the pull request is retargeted at the",
      "default branch (gh pr edit --base, or the merge request's target branch on GitLab). stack reports it",
      "(base, retargeted, reason, and nextAction while the merge still needs ibni publish); a pull request that",
      "is not stacked has no stack field.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    timed: true,
    run: (options) => synchronizeWorkspace({ sessionId: options.session }),
  },
  "record-evidence": {
    usage: "ibni record-evidence --session <id>",
    summary: "Record the verified tree explicitly for older clients.",
    why: "Existing clients can still record a receipt before publishing.",
    details: [
      "Optional: publish records its own receipt. Refuses (recorded: false,",
      "requiresVerify: true, with a nextAction) unless ibni verify passed on exactly this tree.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    timed: true,
    run: (options) => recordEvidence({ sessionId: options.session }),
  },
  publish: {
    usage: "ibni publish --session <id>",
    summary: "Sync, then push the verified branch without force and record its receipt.",
    why: "A push should carry only the exact code that passed the checks.",
    details: [
      "Returns published: false with a nextAction when ibni verify has not passed on the tree",
      "it would push (requiresVerify: true). No separate record-evidence call is needed.",
      "A push failing with an HTTP 5xx from the Git host is retried once.",
      "When the sync leaves the tree ibni verify passed unchanged (the default branch brought nothing new,",
      "or only what the branch already held), it pushes on the existing evidence without a second verify.",
      "After the push, a stacked pull request whose lower one merged is retargeted, as sync describes (stack).",
      "When the pull request has a visual tour of an older commit, nextAction asks for a fresh one.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    timed: true,
    run: (options) => publishWorkspace({ sessionId: options.session }),
  },
  "publish-media": {
    usage: "ibni publish-media --session <id> [--files <a.png,b.gif>]",
    summary: "Publish screenshots and recordings from evidenceDir to the pr-media branch.",
    why: "Screenshots belong in the pull request, not in the code, so they go to a separate pr-media branch in the same repository.",
    details: [
      `Allowed file types: ${[...MEDIA_EXTENSIONS].join(", ")}.`,
      "Files must be inside the session's evidenceDir; returns embeddable GitHub or GitLab URLs.",
      SESSION_LOOKUP,
    ],
    options: {
      session: "The sessionId from prepare or adopt.",
      files: "Comma-separated paths relative to evidenceDir; defaults to every media file in it.",
    },
    timed: true,
    run: (options) => publishMedia({
      sessionId: options.session,
      files: options.files ? options.files.split(",").map((file) => file.trim()).filter(Boolean) : [],
    }),
  },
  "mark-pr": {
    usage: "ibni mark-pr --session <id> --url <pull-request-url>",
    summary: "Record the pull request for a published session.",
    why: "Cleanup must never remove a worktree whose pull request is still open, so this records which pull request a worktree belongs to.",
    details: [
      "Cleanup only removes a workspace once its recorded pull request is merged.",
      "On github.com, nextAction asks for the visual tour until one is published.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt.", url: "The pull request's URL." },
    timed: true,
    run: (options) => markPullRequest({ sessionId: options.session, url: options.url }),
  },
  "publish-tour": {
    usage: "ibni publish-tour --session <id> [--dry-run true]",
    summary: "Publish the pull request's visual tour to its Artifacts tab.",
    why: "A diff shows which lines changed, not what the change does, so the pull request carries a page that explains it in pictures.",
    details: [
      "Run after mark-pr, and again after each later publish. github.com pull requests only.",
      "Reads tour.json from evidenceDir: title, summary, changes, screens, stages, steps and watch, as",
      "commit-pr-writing's references/visual-tour.md describes. Draws them as one page: what differs, a map whose",
      "parts and numbered steps can be selected, and the changed files. Selecting needs no script, since GitHub's",
      "viewer runs none.",
      'A lines entry, "path#L10-L24", becomes those lines of the published commit with the ones the pull request',
      'added marked; "before:path#L10-L24" reads the base instead and marks the ones it removed. Each component is',
      "labelled New, Changed, Removed or Unchanged from what the pull request did to its files.",
      `Limits: ${LIMITS.components} components in ${LIMITS.stages} stages, ${LIMITS.steps} steps, ${LIMITS.excerptLines} lines an excerpt, ${MAX_TOUR_BYTES / 1024 / 1024} MB.`,
      "Refuses a tour over a limit or that contradicts itself, an image without alt text, and what looks like",
      "a secret. Refuses when the pull request's head is not local HEAD.",
      "Publishing again adds a version to the same artifact. Prints url and previewPath, the finished page on disk.",
      "--dry-run true only writes previewPath, and works before the pull request exists.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt.", "dry-run": "true to write the page to previewPath without publishing it." },
    timed: true,
    run: (options) => publishTour({ sessionId: options.session, dryRun: options["dry-run"] === "true" }),
  },
  "ci-wait": {
    usage: "ibni ci-wait --session <id> [--timeout-minutes <n>]",
    summary: "Wait for the pull request's CI checks and report green, or each failure with the end of its log.",
    why: "A run is done only when CI passes on its pull request, so the agent waits for the checks and fixes what fails instead of leaving that to you.",
    details: [
      "Run in the background after mark-pr. Reads the session's recorded pull request and first checks that",
      "the pull request's head, the remote branch and local HEAD are all the recorded publication; otherwise",
      "state is stale, with a reason and nextAction, and nothing is waited on. Then waits up to --timeout-minutes",
      "for the checks to register and finish: GitHub through gh pr checks --watch, GitLab by polling the merge",
      "request's head pipeline through glab api. Holds no lock while it waits.",
      "state is green, failed, pending, none, cancelled or stale. none means no checks and no CI configuration",
      "in the published commit (no .github/workflows/*.yml or *.yaml, no .gitlab-ci.yml), so the run is done.",
      "Where CI is configured, a pull request with no checks yet is waited on until the timeout and then",
      "reported as pending, like checks still running; ciConfig lists the files found.",
      "failed lists each failed check (name, url, logTail): the last 60 lines of a failed",
      "GitHub Actions or GitLab job's log, redacted; a check from another service gives only its url.",
      "Prints one line of JSON with prUrl, headSha, durationMs and, unless green or none, nextAction;",
      "exits 1 unless green or none.",
      "Each wait is recorded, and stats reports ci (waits, rounds that failed, the last state). Each wait",
      "except a stale one also adds a line to the run log, <paths.worktreeRoot>/.ibni/runs.jsonl, which",
      "outlives the workspace: outcome green, no-ci, ci-failed, ci-pending or ci-blocked (cancelled).",
      SESSION_LOOKUP,
    ],
    options: {
      session: "The sessionId from prepare or adopt.",
      "timeout-minutes": `How long to wait for the checks; defaults to ${DEFAULT_CI_TIMEOUT_MINUTES}.`,
    },
    timed: true,
    failed: (result) => !CI_DONE_STATES.includes(result.state),
    run: (options) => waitForCi({ sessionId: options.session, timeoutMinutes: options["timeout-minutes"] }),
  },
  adopt: {
    usage: "ibni adopt --pr <pull-request-url>",
    summary: "Take over the retained workspace of an open pull request from a new session, or report a merged one.",
    why: "Follow-ups start in a new session with /wettaq and the pull request's link; this picks up its worktree, only when the worktree provably belongs to that pull request, and tells the new session what to read first.",
    details: [
      "Finds the workspace that recorded this pull request, then proves the PR is open, its head",
      "branch is the workspace's branch, and its head commit equals the recorded publication, the",
      "remote branch and the clean local HEAD. Only then does it print a new sessionId.",
      "Ownership moves rather than being shared: the previous session id stops working at once.",
      "Any failed check changes nothing.",
      "Also reports dependencies (whether the worktree's lockfiles match the last recorded setup;",
      "current null when it predates ibni setup) and verified (whether ibni verify passed on HEAD's",
      "tree), each with a nextAction when not. It never reinstalls or verifies on its own.",
      "For the follow-up it also prints pr (state, baseBranch, headSha, url), checks (the checks as they stand,",
      "never waited on: state, total, counts, failed) and reviewComments (comments and reviews counts where the",
      "forge reports them, the commands that read them, and a nextAction to read them before changing anything).",
      "A merged pull request is never adopted: it prints merged: true, takes nothing over, and nextAction says",
      "its post-merge steps run from the control checkout on the updated default branch, with no worktree.",
      "That works even when the workspace is already cleaned up, for a pull request URL on a known forge.",
      "It settles what a gone session left behind when the outcome is provable, and reports it: of several",
      "workspaces recording the URL, the one on the PR's head branch, and on that branch's line when more",
      "than one is, is adopted (passedOver lists the rest, untouched); a clean worktree behind the PR's head",
      "(someone pushed to it) is fast-forwarded (fastForwarded); a publish interrupted before or after its",
      "push lands, or a sync that left HEAD where it started, is cleared (settled). It still refuses",
      "uncommitted work, local commits the PR lacks, diverged history and any outcome it cannot prove.",
    ],
    options: { pr: "The pull request's URL, exactly as recorded by mark-pr." },
    timed: true,
    run: (options) => adoptWorkspace({ prUrl: options.pr }),
  },
  info: {
    usage: "ibni info --session <id>",
    summary: "Print one session's workspace: paths, branch, port block, verify command, PR, state and forge, plus the review tool config.json sets.",
    why: "A later step, or you, needs a session's paths, port and pull request without guessing them.",
    details: [
      "ports is the workspace's block (first, size, last) and portEnv the variables setup and verify get;",
      "export them when starting a server by hand.",
      SESSION_LOOKUP,
    ],
    options: { session: "The sessionId from prepare or adopt." },
    run: (options) => workspaceInfo({ sessionId: options.session }),
  },
  list: {
    usage: "ibni list",
    summary: "List the retained workspaces of the current repository.",
    why: "Worktrees are kept for follow-up changes, so you need to see which ones exist and why.",
    details: [
      "unmanaged lists folders under paths.worktreeRoot that ibni did not make, such as a worktree added",
      "by hand, which cleanup never removes. It only reports them; look before removing any, since a",
      "workspace another prepare is still making shows here for a moment too.",
    ],
    options: {},
    run: () => listWorkspaces({}),
  },
  record: {
    usage: "ibni record --session <id> (--verify <pass|fail> | --review <count> [grades] [--open <count>] [--accepted <count>] | --qa <count> [grades] [--open <count>] | --before-shots <taken|skipped>)",
    summary: "Record a verify run, the findings of a review or QA pass, or the before-shots decision.",
    why: "The agent records each verify run, browser check and review as it finishes, so ibni stats, hares and /irrifletti can show how runs went.",
    details: [
      "One result per call; stats reports them.",
      "grades are --blocker, --major, --minor and --nit (decision 0024), each a count. A grade left out",
      "counts as zero, and the grades must add up to the --review or --qa count. Only counts are kept,",
      "never the findings' text.",
      "A --review pass also keeps the worktree's HEAD commit as headSha when nothing is uncommitted,",
      "so hares can tell whether the pull request's head is the commit that was reviewed: record it",
      "after committing the work it reviewed.",
      "ibni verify records its own runs; --verify is for a host that runs the verify command another",
      "way, and never satisfies the record-evidence or publish gate.",
      SESSION_LOOKUP,
    ],
    options: {
      session: "The sessionId from prepare or adopt.",
      verify: "Outcome of a full run of the repository's verify command: pass or fail.",
      review: "Number of findings an independent review pass returned.",
      accepted: "With --review: how many of those findings you accepted (fixed).",
      qa: "Number of findings a rendered QA pass returned.",
      blocker: "With --review or --qa: how many findings were graded blocker.",
      major: "With --review or --qa: how many findings were graded major.",
      minor: "With --review or --qa: how many findings were graded minor.",
      nit: "With --review or --qa: how many findings were graded nit.",
      open: "With --review or --qa: how many of this pass's findings were left unresolved.",
      "before-shots": "Whether before-shots of existing UI were taken or skipped.",
    },
    run: (options) => recordGate({
      sessionId: options.session,
      verify: options.verify,
      review: options.review,
      qa: options.qa,
      beforeShots: options["before-shots"],
      accepted: options.accepted,
      open: options.open,
      blocker: options.blocker,
      major: options.major,
      minor: options.minor,
      nit: options.nit,
    }),
  },
  stats: {
    usage: "ibni stats --session <id>",
    summary: "Print the session's step timings, setup, verify attempts and finding counts as JSON.",
    why: "You need to see where a run spent its time and how often its checks failed.",
    details: [
      SESSION_LOOKUP,
      "verify.history lists each verify run with its outcome, durationMs and queuedMs (the wait for a run slot), and, where the run had a scope, memoryPeakBytes and cpuMs, so you can see whether runs wait too long or need more memory.",
      "review.history and qa.history list each pass with its finding count and, where the pass recorded them, its severity counts, open and accepted counts.",
    ],
    options: { session: "The sessionId from prepare or adopt." },
    run: (options) => workspaceStats({ sessionId: options.session }),
  },
  review: {
    usage: "ibni review --pr <pull-request-url>",
    summary: "Give an agent review of a pull request its own detached worktree at the pull request's head.",
    why: "A review must read the exact code the pull request proposes without touching your checkout or any branch, so it gets a worktree of its own that cleanup removes once the pull request is done.",
    details: [
      "Run from a clone of the pull request's repository (any of its worktrees); only GitHub pull requests,",
      "since the review is posted as a GitHub review. Reads the pull request with gh, refuses one that is not",
      "open, fetches its head (refs/pull/<n>/head) and its base branch, and adds a locked worktree under",
      "paths.worktreeRoot with HEAD detached at the head commit. It never creates a branch.",
      "The worktree's metadata records review (slug, number, headSha, prUrl) and no session, so no lifecycle",
      "command (verify, publish, adopt, mark-pr) can take it, and the guard puts a session working in it in",
      "review mode, where its only write is one COMMENT review on that pull request (decision 0029).",
      "Asking again for the same pull request reuses its worktree and moves it to the current head, unless",
      "it has changes (reused is true). ibni cleanup removes it once the pull request has merged or closed.",
      "Prints operation, worktreePath, slug, number, headSha, prUrl and reused.",
    ],
    options: { pr: "The GitHub pull request's URL." },
    run: (options) => reviewWorkspace({ prUrl: options.pr }),
  },
  cleanup: {
    usage: "ibni cleanup [--dry-run false]",
    summary: "Remove workspaces whose pull requests have merged, and idle ones nobody returns to.",
    why: "Kept worktrees take disk space once their pull requests have merged, or once their pull requests closed or never opened and nobody came back.",
    details: [
      "A dry run by default. Removes a workspace whose pull request merged into the default branch, and,",
      "once idle for workflow.pruneAfterDays (default 14), one with no recorded pull request or whose pull",
      "request closed unmerged; each result says why. It never removes a worktree with uncommitted changes,",
      "one with a setup or verify run in progress, one locked by hand, one whose pull request is open, or",
      "one whose state it cannot determine. A review worktree (ibni review) goes once its pull request has merged",
      "or closed (outcome review). A pruned workspace's local branch is deleted only when the remote",
      "holds all its commits; otherwise it is kept and reported as keptBranch.",
      "Each removal first adds a line to the run log, <paths.worktreeRoot>/.ibni/runs.jsonl (outcome merged,",
      "closed or abandoned), since the workspace's own metadata goes with it.",
      "unmanaged lists folders under paths.worktreeRoot that ibni did not make; they are reported, never removed.",
    ],
    options: { "dry-run": "false to remove; anything else only reports." },
    run: (options) => cleanupWorkspaces({ dryRun: options["dry-run"] !== "false" }),
  },
};

const HELP_FLAGS = new Set(["--help", "-h"]);

export function toolHelp() {
  const width = Math.max(...Object.keys(COMMANDS).map((name) => name.length));
  return [
    "Usage: ibni <command> [options]",
    "",
    "Isolated worktrees per task, through to a published pull request. Output is JSON.",
    "",
    "Commands:",
    ...Object.entries(COMMANDS).map(([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`),
    "",
    "Run ibni <command> --help for its options.",
  ].join("\n");
}

export function commandHelp(name) {
  const command = COMMANDS[name];
  const options = Object.entries(command.options);
  const width = Math.max(0, ...options.map(([option]) => option.length + 2));
  return [
    `Usage: ${command.usage}`,
    "",
    command.summary,
    ...(command.why ? ["", `Why: ${command.why}`] : []),
    ...(command.details.length ? ["", ...command.details] : []),
    ...(options.length ? ["", "Options:", ...options.map(([option, text]) => `  ${`--${option}`.padEnd(width)}  ${text}`)] : []),
  ].join("\n");
}

function parseOptions(args) {
  const [operation, ...rest] = args;
  const options = {};
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new WorkspaceError(`invalid argument ${key ?? ""}`.trim());
    }
    options[key.slice(2)] = value;
  }
  return { operation, options };
}

export async function main(args = process.argv.slice(2)) {
  try {
    const [first, second] = args;
    if (HELP_FLAGS.has(first) || (first === "help" && !second)) {
      process.stdout.write(`${toolHelp()}\n`);
      return;
    }
    if (first === "help" && Object.hasOwn(COMMANDS, second)) {
      process.stdout.write(`${commandHelp(second)}\n`);
      return;
    }
    if (!Object.hasOwn(COMMANDS, first)) {
      throw new WorkspaceError(
        `expected ${Object.keys(COMMANDS).join(", ")}`,
        "Usage: ibni prepare --slug <name> [--prefix <prefix>]\nRun ibni --help for every command.",
      );
    }
    if (args.some((arg) => HELP_FLAGS.has(arg))) {
      process.stdout.write(`${commandHelp(first)}\n`);
      return;
    }
    const { operation, options } = parseOptions(args);
    const command = COMMANDS[operation];
    const startedAt = new Date().toISOString();
    let result;
    try {
      result = await command.run(options);
    } catch (error) {
      if (command.timed) await recordStep({ cwd: process.cwd(), sessionId: options.session, step: operation, startedAt, error });
      throw error;
    }
    if (command.timed) {
      await recordStep({ cwd: process.cwd(), sessionId: result.sessionId ?? options.session, step: operation, startedAt, result });
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (command.failed?.(result)) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`Implementation workspace error: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
