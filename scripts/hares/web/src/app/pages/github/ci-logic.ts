import type { CiRepo, CiRun, RunState } from './models';
import { relativeTime } from '../../core/time';

/** idle: it has workflows but no run on the default branch yet; none: no workflows; unknown: GitHub couldn't be read. */
export type RepoState = 'failing' | 'running' | 'passing' | 'idle' | 'none' | 'unknown';

export function repoState(repo: CiRepo): RepoState {
  if (repo.status === 'no-workflows') return 'none';
  if (repo.status === 'unavailable') return 'unknown';
  const run = repo.latest;
  if (!run) return 'idle';
  if (run.status !== 'completed') return 'running';
  return run.conclusion === 'success' ? 'passing' : 'failing';
}

const ORDER: RepoState[] = ['failing', 'running', 'passing', 'idle', 'unknown', 'none'];

/** Failing repos first, then running, passing and idle; the server order holds inside each. */
export function sortRepos(repos: readonly CiRepo[]): CiRepo[] {
  return repos
    .map((repo, index) => ({ repo, index, rank: ORDER.indexOf(repoState(repo)) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((x) => x.repo);
}

export function tally(repos: readonly CiRepo[]): Record<RepoState, number> {
  const counts: Record<RepoState, number> = { failing: 0, running: 0, passing: 0, idle: 0, none: 0, unknown: 0 };
  for (const repo of repos) counts[repoState(repo)]++;
  return counts;
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const word = (n: number) => WORDS[n] ?? String(n);

function names(list: string[]): string {
  if (list.length <= 2) return list.join(' and ');
  return `${list.length} repos`;
}

export interface CiSummary {
  /** "Main is red in one repo", "Main is green", or "No CI runs to show" when no repo has a run behind it. */
  headline: string;
  /** "verifika failed at lint 40 min ago." or "One run is in progress on thats-fair." */
  detail: string | null;
  /** "Everything else is green." when it is. */
  others: string | null;
}

/**
 * The CI screen's headline, from runs only: "Main is green" needs at least one green run and no red one, so a repo
 * with no workflows, or one GitHub couldn't answer for, never reads as green.
 */
export function summarise(repos: readonly CiRepo[], now = Date.now()): CiSummary {
  const failing = repos.filter((r) => repoState(r) === 'failing');
  const running = repos.filter((r) => repoState(r) === 'running').map((r) => r.repo);
  const passing = repos.filter((r) => repoState(r) === 'passing').length;
  const unknown = repos.filter((r) => repoState(r) === 'unknown').map((r) => r.repo);
  const withoutRuns = repos.some((r) => repoState(r) === 'none' || repoState(r) === 'idle');
  // A repo GitHub couldn't answer for is said out loud, never folded into "green".
  const unknownLine = unknown.length ? `${names(unknown)} couldn’t be read.` : null;
  const runningLine = running.length ? `${word(running.length)} ${running.length === 1 ? 'run is' : 'runs are'} in progress on ${names(running)}.` : null;
  if (failing.length) {
    const first = failing[0].latest!;
    const what = failing.length === 1
      ? `${failing[0].repo} failed${first.failedJob ? ` at ${first.failedJob}` : ''} ${relativeTime(first.startedAt, now)}.`
      : `${names(failing.map((r) => r.repo))} failed.`;
    return {
      headline: `Main is red in ${failing.length === 1 ? 'one repo' : `${word(failing.length).toLowerCase()} repos`}`,
      detail: [what, runningLine, unknownLine].filter(Boolean).join(' '),
      others: passing && !running.length ? (unknown.length || withoutRuns ? 'Every other repo with runs is green.' : 'Everything else is green.') : null,
    };
  }
  if (passing) return { headline: 'Main is green', detail: [runningLine, unknownLine].filter(Boolean).join(' ') || null, others: null };
  if (running.length) return { headline: 'Main is running', detail: runningLine, others: null };
  return { headline: 'No CI runs to show', detail: 'No repo has a run on its default branch yet.', others: null };
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** "verify on main failed at lint, step oxlint" */
export function runLine(run: CiRun): string {
  const where = `${run.workflow} on ${run.branch}`;
  if (run.status !== 'completed') {
    return run.jobsDone !== null && run.jobsTotal !== null ? `${where}, ${run.jobsDone} of ${run.jobsTotal} jobs done` : `${where} is running`;
  }
  if (run.conclusion === 'success') return `${where} passed`;
  if (run.conclusion === 'cancelled') return `${where} was cancelled`;
  if (run.conclusion === 'timed_out') return `${where} timed out`;
  const at = run.failedJob ? ` at ${run.failedJob}` : '';
  const step = run.failedStep ? `, step ${run.failedStep}` : '';
  return `${where} failed${at}${step}`;
}

/** The phone's line under a repo: "Failed at lint, 40 minutes ago", "Running deploy, 3 of 5 jobs", "Passed, 2 hours ago". */
export function shortLine(repo: CiRepo, now: number): string {
  const run = repo.latest;
  if (!run) return 'No run on the default branch yet';
  const ago = relativeTime(run.startedAt, now);
  switch (repoState(repo)) {
    case 'failing': return `${run.conclusion === 'cancelled' ? 'Cancelled' : run.conclusion === 'timed_out' ? 'Timed out' : 'Failed'}${run.failedJob ? ` at ${run.failedJob}` : ''}, ${ago}`;
    case 'running': return `Running ${run.workflow}${run.jobsDone !== null && run.jobsTotal !== null ? `, ${run.jobsDone} of ${run.jobsTotal} jobs` : ''}`;
    default: return `Passed, ${ago}`;
  }
}

/** "40 min ago, 1m 52s" for a finished run, "started 2 min ago" for a running one. */
export function runWhen(run: CiRun, now: number): string {
  const ago = relativeTime(run.startedAt, now);
  if (run.status !== 'completed') return `started ${ago}`;
  return run.durationSeconds === null ? ago : `${ago}, ${formatDuration(run.durationSeconds)}`;
}

/** 0 to 100, or null when the server did not say how many jobs there are. */
export function progress(run: CiRun): number | null {
  if (run.status === 'completed' || !run.jobsTotal || run.jobsDone === null) return null;
  return Math.min(100, Math.round((run.jobsDone / run.jobsTotal) * 100));
}

export type HistoryCell = RunState | 'none';

/** Always `size` cells, oldest first: runs the repo does not have yet are empty cells on the left. */
export function paddedHistory(history: readonly RunState[], size: number): HistoryCell[] {
  const recent = history.slice(-size);
  return [...Array<HistoryCell>(size - recent.length).fill('none'), ...recent];
}

export function historyAria(history: readonly RunState[]): string {
  const failed = history.filter((h) => h === 'fail').length;
  const base = `Last ${history.length} ${history.length === 1 ? 'run' : 'runs'}`;
  return failed ? `${base}, ${failed} failed` : base;
}
