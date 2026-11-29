/** Shapes the GitHub screens read. github-api.ts documents which endpoint returns which. */

export type CheckState = 'pass' | 'fail' | 'pending';

/**
 * How current a GitHub list is (the github field of /api/prs, /api/issues and /api/ci). The server answers from what it
 * last read and refreshes in the background, so a list can be partial or old for a moment.
 */
export interface GithubFreshness {
  /** Repos whose first read from GitHub hasn't finished; they appear once it has. */
  loading: string[];
  /** When the oldest answer was current, set only once it is a few minutes old (its refreshes are failing or waiting). */
  asOf: string | null;
  /** When GitHub's rate limit lets ħares read again; null while it isn't waiting. */
  rateLimitedUntil: string | null;
}
/** The four groups the server sorts open pull requests into. One pull request can be in several (a failing bump is in both). */
export type PrGroup = 'review' | 'ready' | 'failing' | 'bumps';
export type BumpKind = 'major' | 'minor' | 'patch' | 'security';
export type SessionState = 'working' | 'waiting' | 'idle' | 'done';

/** A session that ħares can show, linked by evidence (branch name, transcript, pull request body). */
export interface LinkedSession {
  id: string;
  title: string;
  state: SessionState;
}

export interface PrSummary {
  repo: string;
  number: number;
  title: string;
  /** The pull request on github.com. */
  url: string;
  author: string;
  /** Dependabot, Renovate and the like. */
  bot: boolean;
  draft: boolean;
  createdAt: string;
  additions: number;
  deletions: number;
  groups: PrGroup[];
  /** One entry per check, in display order. */
  checks: CheckState[];
  /** Why checks failed, in the server's words ("verify:ci failed at lint"); null when none failed or it is unknown. */
  failureNote: string | null;
  /** Why the checks couldn't be read, in the server's words; null when they were read. Unknown is never shown as passed. */
  checksUnknown: string | null;
  /** A workflow run whose failed jobs can be rerun; null when there is none. */
  ciRunId: number | null;
  /** Review threads still open (GitHub's isResolved is false); null when the server could not tell. */
  unresolvedThreads: number | null;
  bump: BumpKind | null;
  docsOnly: boolean;
  headSha: string;
  headRef: string;
  baseRef: string;
  commits: number;
  /** The workflow that runs after a merge into the base branch, when there is one. */
  deployWorkflow: string | null;
  session: LinkedSession | null;
}

export interface CheckRun {
  name: string;
  state: CheckState;
  /** "4m 12s"; null while pending. */
  duration: string | null;
  url: string | null;
}

export interface ChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface ThreadComment {
  id: number;
  author: string;
  /** Written by you. */
  mine?: boolean;
  createdAt: string;
  /** The comment on github.com. */
  url?: string;
  /** Sanitised on the server, and rendered through Angular's sanitiser again. */
  bodyHtml: string;
}

/** A review thread: comments on a line of the diff, resolved or not. General conversation comments are ThreadComments in PrDetail.comments. */
export interface Thread {
  /** The first comment's id: replies go to it. */
  id: number;
  path: string | null;
  /** Null when the line is gone (an outdated thread). */
  line: number | null;
  resolved: boolean;
  /** The code the thread was written against has changed. */
  outdated?: boolean;
  comments: ThreadComment[];
}

export interface PrReadiness {
  ready: boolean;
  checks: { name: string; pass: boolean; detail: string }[];
}

export interface PrDetail extends PrSummary {
  state: 'open' | 'closed' | 'merged';
  changedFiles: number;
  /** The issue this pull request closes or came from, when known by evidence. */
  issue: number | null;
  /** Sanitised on the server, and rendered through Angular's sanitiser again. */
  bodyHtml: string;
  checkRuns: CheckRun[];
  files: ChangedFile[];
  /** Review threads only. */
  threads: Thread[];
  /** The general conversation on the pull request, in time order. */
  comments: ThreadComment[];
  readiness: PrReadiness;
  /** A preview deployment, when the pull request has one. */
  previewUrl: string | null;
}

export interface Issue {
  repo: string;
  number: number;
  title: string;
  url: string;
  labels: string[];
  createdAt: string;
  /** A session that is already working on it. */
  session: LinkedSession | null;
}

/** An issue in full, for its page in ħares. */
export interface IssueDetail extends Issue {
  state: 'open' | 'closed';
  author: string;
  /** Sanitised on the server, and rendered through Angular's sanitiser again. */
  bodyHtml: string;
  comments: { id: number; author: string; createdAt: string; url: string; bodyHtml: string }[];
}

/** How many open issues a configured repo has, or why it couldn't be read. */
export interface RepoIssues {
  repo: string;
  status: 'ok' | 'unavailable';
  open: number;
  reason: string | null;
}

export interface Label {
  name: string;
  /** Hex without the hash, as GitHub gives it; null when it gave none. */
  color: string | null;
}

export type RunState = 'pass' | 'fail' | 'running';

export interface CiRun {
  id: number;
  /** The workflow's name, or several joined with "and" ("verify and docs"). */
  workflow: string;
  branch: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out' | null;
  startedAt: string;
  durationSeconds: number | null;
  jobsDone: number | null;
  jobsTotal: number | null;
  failedJob: string | null;
  failedStep: string | null;
  url: string;
}

export interface CiRepo {
  repo: string;
  /** ok: it has workflows (latest may still be null before its first run); no-workflows; unavailable: GitHub couldn't be read. */
  status: 'ok' | 'no-workflows' | 'unavailable';
  /** Why it is unavailable, in the server's words. */
  reason: string | null;
  /** The newest run on the default branch; null when the repo has none. */
  latest: CiRun | null;
  /** Up to 20 runs on the default branch, oldest first. */
  history: RunState[];
}

export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';
/** What a session started from a pull request should do first. */
export type SessionAsk = 'review-comments' | 'failing-check';

/** The coding agents "Ask an agent to review" names: Claude Code, Codex, OpenCode and Antigravity. */
export type ReviewAgentId = 'claude' | 'codex' | 'opencode' | 'agy';

/** One agent, as this machine has it. Only an available one can review; reason says why another can't. */
export interface ReviewAgent {
  id: ReviewAgentId;
  name: string;
  installed: boolean;
  available: boolean;
  reason: string | null;
}
