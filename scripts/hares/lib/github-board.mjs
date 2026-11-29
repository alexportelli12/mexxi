// The cross-repository board (read-only): per configured repository, open pull
// requests grouped for the person, open issues, recent Actions runs with "main
// red", and one pull request's detail. Every call is a GET or a read-only GraphQL
// query with the read-only token (github.mjs); writes are in github-write.mjs and never here.
//
// The board is served stale-while-revalidate: each repository's last good answer
// is kept in memory and in the state directory (github-board.json), so a screen
// and a restart both start warm. A loop refreshes it in the background, about
// every minute while the app is open and every five minutes otherwise, and
// onChange names a repository whose answer changed, for the live stream. Requests
// are conditional (a 304 costs no rate limit), finished runs' jobs are read once,
// readiness is worked out after the list rather than before it, and a repository
// whose token is short of rate limit waits for the reset instead of failing.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HttpError } from "./errors.mjs";
import { GithubUnavailable, createConditionalCache, githubClientFor, readGithubToken, slugForRepository, tokenSource } from "./github.mjs";
import { sanitizeHtml } from "./html-sanitize.mjs";
import { changesRequestedBy, ownReadiness } from "./own-readiness.mjs";

// A pull request's or issue's detail, labels and branch lookups: kept briefly, as before the board was kept.
const CACHE_MS = 30_000;
// An answer older than this is refreshed in the background when a screen asks for it.
const STALE_MS = 60_000;
// How often the loop refreshes each repository: while someone has the app open, and while nobody does
// (the notifier reads the board at the same five-minute pace).
const REFRESH_ACTIVE_MS = 60_000;
const REFRESH_IDLE_MS = 5 * 60_000;
const TICK_MS = 15_000;
// An answer older than this is shown with the time it was current: its refreshes have been failing or waiting.
const SHOW_AGE_MS = 3 * 60_000;
// Below this many calls left in a window, a token's repositories wait for the reset.
const RATE_FLOOR = 100;
// When GitHub refuses for the rate limit without saying when it resets.
const RATE_RETRY_MS = 60_000;
const SNAPSHOT_FILE = "github-board.json";
const SNAPSHOT_VERSION = 1;
const MAX_FINISHED_JOBS = 2000;
const LIST_PAGE = 50;
// Runs on the default branch the CI screen draws: the newest one and a history of up to 20.
const RUNS_PER_REPO = 20;
const HTML = "application/vnd.github.html+json";
const BOT_AUTHORS = /^(?:dependabot(?:\[bot\])?|renovate(?:\[bot\])?|app\/(?:dependabot|renovate))$/i;
// Verdicts a rerun on the same commit can turn green (cancelled is not one: a newer push cancels). "error" is a commit status's.
const RED = new Set(["failure", "error", "timed_out", "startup_failure", "action_required"]);
const THREAD_FIELDS = "isResolved isOutdated path line comments(first: 1) { nodes { databaseId } }";
// Every open pull request with what its row needs, in one query: REST would take a list call plus a reviews and a
// detail call per pull request, and one more query for the threads. Checks stay on REST (readChecks).
const LIST_PULLS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${LIST_PAGE}, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage }
      nodes {
        number title url isDraft createdAt updatedAt headRefName headRefOid baseRefName
        author { login url }
        labels(first: 20) { nodes { name } }
        mergeable additions deletions changedFiles
        commits { totalCount }
        reviewRequests(first: 1) { totalCount }
        reviews(first: 100) { totalCount pageInfo { hasNextPage } nodes { databaseId state author { login } } }
        reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
      }
    }
  }
}`;
const DETAIL_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { ${THREAD_FIELDS} } }
    }
  }
}`;
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)(\d{1,7})\b/gi;

const person = (user) => (user ? { login: user.login, url: user.html_url ?? null } : null);
const pagedHint = (items) => items.length >= LIST_PAGE;
const MERGEABLE = { MERGEABLE: true, CONFLICTING: false };

/** Issue numbers a pull request body closes ("Closes #12", "fixes owner/repo#3"), only in the pull request's own repository. */
export function closingIssues(body, slug) {
  const numbers = new Set();
  for (const match of String(body ?? "").matchAll(CLOSES)) {
    if (!match[1] || match[1].toLowerCase() === slug.toLowerCase()) numbers.add(Number(match[2]));
  }
  return [...numbers].sort((a, b) => a - b);
}

// The GitHub Actions app: a job is the check run Actions publishes, under the job's name, so a ciCheck names a job.
const ACTIONS_APP_ID = 15368;

/**
 * The checks on a commit, read from what a fine-grained token can read: GitHub Actions' workflow runs and their jobs,
 * plus commit statuses. GitHub's check-runs API takes only GitHub App tokens, so a fine-grained token gets an error
 * for every request there; a check that a third-party app publishes only as a check run is therefore not seen.
 * Jobs come back shaped like check runs, so everything that judged check runs judges them unchanged.
 * @param {{ getAll: Function }} client a githubClient
 * @param {{ attempts?: boolean, finishedJobs?: Map<string, object[]> | null }} [options] attempts: every attempt of each job (to spot
 *   a green rerun), else the latest. finishedJobs keeps the jobs of a run that has finished, which can't change, so they are read once.
 * @returns {Promise<{ runs: object[], statuses: object[] }>}
 */
export async function readChecks(client, sha, { attempts = false, finishedJobs = null } = {}) {
  const [workflowRuns, statuses] = await Promise.all([
    client.getAll(`actions/runs?head_sha=${sha}&per_page=100`, "workflow_runs"),
    client.getAll(`commits/${sha}/statuses?per_page=100`),
  ]).catch((error) => {
    if (error.status !== 403) throw error;
    const denied = new Error(`${error.message}; the token needs read-only access to Actions and commit statuses`);
    denied.status = 403;
    throw denied;
  });
  const perRun = await Promise.all(workflowRuns.map(async (run) => {
    const filter = attempts ? "all" : "latest";
    // A rerun is a new attempt of the same run, so the attempt is part of the key.
    const key = `${client.slug}:${run.id}:${run.run_attempt ?? 1}:${filter}`;
    const finished = run.status === "completed" && finishedJobs !== null;
    let jobs = finished ? finishedJobs.get(key) : undefined;
    if (!jobs) {
      jobs = await client.getAll(`actions/runs/${run.id}/jobs?filter=${filter}&per_page=100`, "jobs");
      if (finished) {
        finishedJobs.set(key, jobs);
        if (finishedJobs.size > MAX_FINISHED_JOBS) finishedJobs.delete(finishedJobs.keys().next().value);
      }
    }
    // A queued run has no jobs yet, and one that failed to start never gets any: the run itself stands in for them.
    const items = jobs.length ? jobs : [{ ...run, head_sha: run.head_sha }];
    return items.map((item) => ({
      id: item.id, name: String(item.name), app: { id: ACTIONS_APP_ID }, head_sha: item.head_sha ?? run.head_sha,
      status: item.status, conclusion: item.conclusion ?? null, html_url: item.html_url ?? null,
    }));
  }));
  return { runs: perRun.flat(), statuses };
}

/** Latest check run per name (and app) with its verdict: "failing" if any ended red, "pending" if any is still running, else "passing". */
export function summarizeChecks(runs, statuses = []) {
  const newest = new Map();
  for (const run of [...runs].sort((a, b) => a.id - b.id)) newest.set(`${run.app?.id ?? ""}:${run.name}`, run);
  const checks = [...newest.values()].map((run) => ({
    name: String(run.name), status: run.status, conclusion: run.conclusion ?? null, url: run.html_url ?? null, runId: run.id,
  }));
  const latestStatus = new Map();
  for (const status of [...statuses].sort((a, b) => a.id - b.id)) latestStatus.set(status.context, status);
  const contexts = [...latestStatus.values()].map((status) => ({ name: String(status.context), status: status.state === "pending" ? "in_progress" : "completed", conclusion: status.state === "pending" ? null : status.state, url: status.target_url ?? null, runId: null }));
  const allChecks = [...checks, ...contexts];
  const bad = allChecks.filter((check) => check.status === "completed" && RED.has(check.conclusion));
  const pending = allChecks.filter((check) => check.status !== "completed");
  const state = bad.length ? "failing" : pending.length ? "pending" : allChecks.length ? "passing" : "none";
  return { state, checks: allChecks, failing: bad.map((check) => check.name), pending: pending.map((check) => check.name) };
}

/** The rows' groups, each pull request in one (most urgent first), and on each row every group it belongs to. */
function groupItems(items) {
  const groups = { toReview: [], ready: [], failing: [], bumps: [], other: [] };
  for (const item of items) {
    // Every group a pull request belongs to (a failing bump is in both), for the web app's chips.
    item.groups = [];
    if (item.needsReview && !item.bump) item.groups.push("review");
    if (item.ready) item.groups.push("ready");
    if (item.checks.state === "failing") item.groups.push("failing");
    if (item.bump) item.groups.push("bumps");
    // One group each, most urgent first. A bump that fails is "failing": bumps are otherwise judged like any pull request.
    if (item.checks.state === "failing") groups.failing.push(item);
    else if (item.ready) groups.ready.push(item);
    else if (item.bump) groups.bumps.push(item);
    else if (item.needsReview) groups.toReview.push(item);
    else groups.other.push(item);
  }
  return groups;
}

/** A refreshed answer over the last good one: a part (or the whole repository) that failed this time keeps what it last showed, marked with why. */
function keepLastGood(previous, next) {
  if (!previous) return next;
  if (next.error && !previous.error) return { ...previous, refreshError: next.error };
  const kept = { ...next };
  for (const part of ["pulls", "issues", "actions"]) {
    if (next[part]?.error && previous[part] && !previous[part].error) kept[part] = { ...previous[part], refreshError: next[part].error };
  }
  return kept;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Which kind of call a path is, for the timing line. */
function callKind(apiPath) {
  if (apiPath === "/graphql") return "graphql";
  const rest = apiPath.replace(/^\/repos\/[^/]+\/[^/]+/, "");
  if (rest === "") return "repository";
  if (/^\/actions\/runs\/\d+\/jobs$/.test(rest)) return "jobs";
  if (rest === "/actions/runs") return "runs";
  if (/^\/commits\/[^/]+\/statuses$/.test(rest)) return "statuses";
  return rest.split("/")[1] ?? "other";
}

/**
 * @param {{ settings: object, stateDir: string, fetch?: typeof fetch, now?: () => number,
 *   readiness?: { forPr(target: { repo: string, number: number, sessionId?: string|null }): Promise<{ ready: boolean }> },
 *   linkedSession?: (target: { repo: string, number: number, branch: string }) => string|null|Promise<string|null>,
 *   readToken?: (stateDir: string) => string, log?: (message: string) => void, onChange?: (repo: string) => void }} options
 *   fetch, now, readiness, linkedSession, readToken and log are injected by tests. Without readiness no pull request a
 *   session made is "ready". With linkedSession, a pull request no session made is ready on GitHub's facts alone:
 *   not a draft, mergeable and every check green; one a session made keeps the readiness gate, worked out after the
 *   list is answered. onChange hears the name of each repository whose answer changed.
 */
export function createGithubBoard({ settings, stateDir, fetch = globalThis.fetch, now = () => Date.now(), readiness = null, linkedSession = null, readToken = readGithubToken, log = (message) => console.error(message), onChange = () => {} }) {
  const cache = new Map();
  const repositories = () => settings.hares.repositories;
  const repositoryNamed = (name) => {
    const repository = repositories().find((candidate) => candidate.name === name);
    if (!repository) throw new HttpError(404, "No such repository in hares.repositories.");
    return repository;
  };
  const snapshotFile = path.join(stateDir, SNAPSHOT_FILE);
  /** Each repository's last answer: { at, readAt, value }. at is when the answer was current, which the screens see;
   * readAt is when GitHub was last asked, which paces refreshes, so a part that keeps failing isn't asked again early. */
  const snapshots = loadSnapshots();
  const refreshing = new Map();
  const background = new Set();
  const conditional = createConditionalCache();
  const finishedJobs = new Map();
  /** Readiness found after the list, per repository: "number@head:session" to ready. */
  const readyKnown = new Map();
  /** A token owner short of rate limit, to when it resets (ms). */
  const limits = new Map();
  const measured = new Set();

  function loadSnapshots() {
    const loaded = new Map();
    try {
      const saved = JSON.parse(readFileSync(snapshotFile, "utf8"));
      if (saved?.version !== SNAPSHOT_VERSION) return loaded;
      for (const repository of repositories()) {
        const entry = saved.repos?.[repository.name];
        if (Number.isFinite(entry?.at) && entry.value && typeof entry.value === "object" && entry.value.name === repository.name) loaded.set(repository.name, { at: entry.at, readAt: Number.isFinite(entry.readAt) ? entry.readAt : entry.at, value: entry.value });
      }
    } catch { /* no saved board yet, or one that can't be read: start cold */ }
    return loaded;
  }

  function saveSnapshots() {
    const temporary = `${snapshotFile}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: SNAPSHOT_VERSION, repos: Object.fromEntries(snapshots) }), { mode: 0o600 });
      renameSync(temporary, snapshotFile);
    } catch (error) {
      log(`hares: couldn't save the GitHub board for a warm restart: ${error.message}`);
    }
  }

  /** Background work, so a refresh of everything can wait for it to settle. */
  function track(promise) {
    background.add(promise);
    const done = () => background.delete(promise);
    promise.then(done, done);
    return promise;
  }

  async function cached(key, { fresh = false } = {}, load) {
    const hit = cache.get(key);
    if (!fresh && hit && now() - hit.at < CACHE_MS) return hit.value;
    const value = await load();
    cache.set(key, { at: now(), value });
    return value;
  }

  /** Remembers a token owner whose rate limit is nearly or wholly spent, until its reset. */
  function noteRate(owner, rate) {
    if (rate.remaining === null || rate.remaining >= RATE_FLOOR || rate.resetAt === null) return;
    if (rate.resetAt > (limits.get(owner) ?? 0)) limits.set(owner, rate.resetAt);
  }
  function noteRateLimitError(slug, error) {
    if (!error?.rateLimit) return;
    const { resetAt, retryAfterMs } = error.rateLimit;
    const until = retryAfterMs !== null ? now() + retryAfterMs : resetAt ?? now() + RATE_RETRY_MS;
    const owner = slug.split("/")[0].toLowerCase();
    if (until > (limits.get(owner) ?? 0)) limits.set(owner, until);
  }

  // The repository owner's token: a fine-grained token reads one owner's repositories only. Every request is
  // conditional, and every answer's rate-limit headers are noted; stats, when given, collect the call timings.
  const clientFor = (repository, stats = null) => githubClientFor(repository, {
    stateDir, fetch, readToken, conditional,
    observe: (event) => {
      noteRate(event.slug.split("/")[0].toLowerCase(), event.rate);
      if (!stats) return;
      const kind = callKind(event.path);
      const entry = stats.get(kind) ?? { count: 0, ms: 0, slowest: 0, notModified: 0 };
      entry.count += 1;
      entry.ms += event.ms;
      entry.slowest = Math.max(entry.slowest, event.ms);
      if (event.status === 304) entry.notModified += 1;
      stats.set(kind, entry);
    },
  });

  /** A GitHub failure becomes a reason on that repository's card, not a failed board. */
  async function guarded(repository, read) {
    try {
      return { ...(await read()), error: null };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return { error: error instanceof GithubUnavailable ? error.message : `${error.message}.` };
    }
  }

  async function checksFor(client, sha) {
    const { runs, statuses } = await readChecks(client, sha, { finishedJobs });
    return summarizeChecks(runs, statuses);
  }

  /** The thread states of one pull request from GraphQL, or null (logged) when unavailable. */
  async function threadStates(client, number) {
    try {
      const [owner, name] = client.slug.split("/");
      const data = await client.graphql(DETAIL_THREADS_QUERY, { owner, name, number });
      const { nodes, pageInfo } = data.repository.pullRequest.reviewThreads;
      return { nodes, complete: !pageInfo?.hasNextPage };
    } catch (error) {
      log(`hares: review threads of ${client.slug}#${number} unavailable, showing them as unresolved: ${error.message}`);
      return null;
    }
  }

  const readyKey = (item) => `${item.number}@${item.headSha}:${item.sessionId ?? ""}`;

  /**
   * The open pull requests, grouped. Readiness for one a session made is the slow read (seven calls), so the list
   * never waits for it: each row shows what readiness last said for the same head, and toCheck collects the rows
   * for checkReadiness to work out afterwards.
   */
  async function groupPulls(repository, client, toCheck) {
    const [owner, name] = client.slug.split("/");
    const connection = (await client.graphql(LIST_PULLS_QUERY, { owner, name })).repository.pullRequests;
    const items = await Promise.all(connection.nodes.map(async (pull) => {
      // Unknown keeps its reason, so the list can say why rather than show "passed".
      const checks = await checksFor(client, pull.headRefOid).catch((error) => ({ state: "unknown", checks: [], failing: [], pending: [], error: `${error.message}.` }));
      const reviews = pull.reviews.pageInfo?.hasNextPage ? null : pull.reviews.nodes.map((review) => ({ id: review.databaseId, state: review.state, user: review.author ? { login: review.author.login } : null }));
      const bump = BOT_AUTHORS.test(pull.author?.login ?? "");
      const needsReview = !pull.isDraft && (pull.reviewRequests.totalCount > 0 || pull.reviews.totalCount === 0);
      const threads = pull.reviewThreads;
      return {
        repo: repository.name, number: pull.number, title: pull.title, url: pull.url, draft: pull.isDraft === true, bump,
        author: pull.author ? { login: pull.author.login, url: pull.author.url ?? null } : null, headSha: pull.headRefOid, branch: pull.headRefName, baseRef: pull.baseRefName, updatedAt: pull.updatedAt,
        labels: pull.labels.nodes.map((label) => label.name), checks: { state: checks.state, failing: checks.failing, pending: checks.pending, error: checks.error ?? null },
        checkList: checks.checks.map((check) => ({ name: check.name, status: check.status, conclusion: check.conclusion, url: check.url })),
        ciRunId: failedWorkflowRun(checks.checks),
        createdAt: pull.createdAt ?? null, mergeable: MERGEABLE[pull.mergeable] ?? null,
        additions: pull.additions ?? 0, deletions: pull.deletions ?? 0, commits: pull.commits?.totalCount ?? 0, changedFiles: pull.changedFiles ?? 0,
        // More threads than one page holds would make the count a floor, so it is "can't tell", never an invented number.
        unresolvedThreads: threads.pageInfo?.hasNextPage ? null : threads.nodes.filter((thread) => thread.isResolved === false).length,
        needsReview, ready: false, sessionId: null, groups: [],
        changesRequested: changesRequestedBy(reviews),
      };
    }));
    if (linkedSession) {
      await Promise.all(items.map(async (item) => {
        try { item.sessionId = (await linkedSession({ repo: repository.name, number: item.number, branch: item.branch })) ?? null; } catch { item.sessionId = null; }
      }));
    }
    // A pull request no session made has no run, review or approval to wait for: GitHub's own facts decide (own-readiness.mjs).
    const ownFacts = (item) => linkedSession !== null && item.sessionId === null;
    for (const item of items.filter(ownFacts)) {
      item.ready = ownReadiness({ draft: item.draft, mergeable: item.mergeable, headSha: item.headSha, checks: item.checks, changesRequested: item.changesRequested }).ready;
    }
    // Only a pull request that could be ready is asked about; until the answer comes, the last one for this head stands.
    // After a restart that is the saved board's, so a ready pull request doesn't drop out of Ready while readiness runs.
    if (readiness) {
      const saved = snapshots.get(repository.name)?.value?.pulls?.pulls;
      const known = readyKnown.get(repository.name) ?? new Map(saved ? Object.values(saved).flat().map((item) => [readyKey(item), item.ready === true]) : []);
      for (const item of items.filter((entry) => !ownFacts(entry) && !entry.draft && entry.checks.state === "passing")) {
        item.ready = known.get(readyKey(item)) === true;
        toCheck.push({ key: readyKey(item), target: { repo: repository.name, number: item.number, sessionId: item.sessionId } });
      }
    }
    return { pulls: groupItems(items), pullsTruncated: connection.pageInfo?.hasNextPage === true || pagedHint(connection.nodes) };
  }

  /** Works out readiness for the rows that could be ready, then regroups the stored answer if any changed. */
  async function checkReadiness(name, toCheck) {
    const results = await Promise.all(toCheck.map(async ({ key, target }) => {
      try {
        return [key, (await readiness.forPr(target)).ready === true];
      } catch {
        return [key, false]; // can't tell is never "ready"
      }
    }));
    // Only this refresh's rows are kept, so an old head's answer doesn't linger.
    const answers = new Map(results);
    readyKnown.set(name, answers);
    const entry = snapshots.get(name);
    const groups = entry?.value?.pulls?.pulls;
    if (!groups) return;
    const items = Object.values(groups).flat().map((item) => ({ ...item }));
    let changed = false;
    for (const item of items) {
      const ready = answers.get(readyKey(item));
      if (ready === undefined || ready === item.ready) continue;
      item.ready = ready;
      changed = true;
    }
    if (!changed) return;
    snapshots.set(name, { ...entry, value: { ...entry.value, pulls: { ...entry.value.pulls, pulls: groupItems(items) } } });
    saveSnapshots();
    onChange(name);
  }

  async function readIssues(repository, client) {
    const raw = await client.get(`issues?state=open&sort=updated&direction=desc&per_page=${LIST_PAGE}`);
    const issues = raw.filter((issue) => !issue.pull_request).map((issue) => ({
      repo: repository.name, number: issue.number, title: issue.title, url: issue.html_url, author: person(issue.user),
      labels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)), comments: issue.comments ?? 0, updatedAt: issue.updated_at,
    }));
    return { issues, issuesTruncated: pagedHint(raw) };
  }

  async function readActions(repository, client) {
    const info = await client.repository();
    const defaultBranch = info.default_branch;
    // Asked for the default branch only: the newest runs of a busy repository are often all on pull request branches.
    const [body, workflows] = await Promise.all([
      client.get(`actions/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=${RUNS_PER_REPO}`),
      client.get("actions/workflows?per_page=1"),
    ]);
    const runs = (body.workflow_runs ?? []).map((run) => ({
      id: run.id, workflowId: run.workflow_id, name: run.name, branch: run.head_branch, sha: run.head_sha, event: run.event,
      status: run.status, conclusion: run.conclusion ?? null, url: run.html_url, createdAt: run.created_at,
      startedAt: run.run_started_at ?? run.created_at ?? null, updatedAt: run.updated_at ?? null,
    }));
    // The newest finished run of each workflow on the default branch: red if any workflow's latest verdict is red.
    const latest = new Map();
    for (const run of runs.filter((entry) => entry.branch === defaultBranch && entry.status === "completed").sort((a, b) => a.id - b.id)) latest.set(run.workflowId, run);
    const redRuns = [...latest.values()].filter((run) => RED.has(run.conclusion));
    return {
      defaultBranch, runs, workflows: typeof workflows?.total_count === "number" ? workflows.total_count : null,
      main: { red: redRuns.length > 0, failing: redRuns.map((run) => ({ name: run.name, runId: run.id, url: run.url, sha: run.sha })) },
    };
  }

  /** One repository read from GitHub now: its pull requests, issues and Actions, each failing on its own. */
  async function readRepository(repository, stats, toCheck) {
    return guarded(repository, async () => {
      const client = await clientFor(repository, stats);
      const settle = async (read) => {
        try {
          return await read();
        } catch (error) {
          noteRateLimitError(client.slug, error);
          return { error: `${error.message}.` };
        }
      };
      const [pulls, issues, actions] = await Promise.all([settle(() => groupPulls(repository, client, toCheck)), settle(() => readIssues(repository, client)), settle(() => readActions(repository, client))]);
      return { name: repository.name, slug: client.slug, pulls, issues, actions };
    });
  }

  /** The owner whose token reads a repository, lower-cased, or null when that can't be worked out. */
  async function ownerOf(repository) {
    try {
      return (snapshots.get(repository.name)?.value?.slug ?? (await slugForRepository(repository))).split("/")[0].toLowerCase();
    } catch {
      return null;
    }
  }

  /** When a repository's token is waiting out the rate limit (ms), or null; a wait that is over is forgotten. */
  async function limitedUntil(repository) {
    const owner = await ownerOf(repository);
    if (owner === null) return null;
    const until = limits.get(owner);
    if (until === undefined) return null;
    if (until > now()) return until;
    limits.delete(owner);
    return null;
  }

  /** Reads a repository from GitHub and stores the answer; one read at a time per repository. */
  function refresh(repository) {
    const name = repository.name;
    if (refreshing.has(name)) return refreshing.get(name);
    const run = (async () => {
      const previous = snapshots.get(name) ?? null;
      const owner = await ownerOf(repository);
      const waitedBefore = owner !== null && limits.has(owner);
      if ((await limitedUntil(repository)) !== null) {
        if (previous) return previous.value;
        const waiting = { name, error: "GitHub's rate limit is spent for now; ħares reads again once it resets.", pulls: null, issues: null, actions: null };
        snapshots.set(name, { at: now(), readAt: now(), value: waiting });
        return waiting;
      }
      const started = now();
      const stats = new Map();
      const toCheck = [];
      const fresh = await readRepository(repository, stats, toCheck);
      const value = keepLastGood(previous?.value ?? null, fresh);
      // A repository that kept any part of its last good answer, or all of it, keeps the time that answer was current,
      // so the screens say how old it is rather than show it as current.
      const keptOld = ["pulls", "issues", "actions"].some((part) => value[part]?.refreshError) || Boolean(value.refreshError);
      const at = keptOld && previous ? previous.at : now();
      const wasOld = previous !== null && started - previous.at > SHOW_AGE_MS;
      snapshots.set(name, { at, readAt: now(), value });
      saveSnapshots();
      if (!measured.has(name)) {
        // The first read of each repository since ħares started is the cold one: say where its time went.
        measured.add(name);
        const total = [...stats.values()].reduce((sum, entry) => sum + entry.count, 0);
        const calls = [...stats].sort((a, b) => b[1].ms - a[1].ms).map(([kind, entry]) => `${kind} ${entry.count}× ${entry.ms} ms (slowest ${entry.slowest} ms${entry.notModified ? `, ${entry.notModified} not modified` : ""})`);
        log(`hares: GitHub board for ${name} read in ${now() - started} ms with ${plural(total, "call")}: ${calls.join(", ") || "none"}`);
      }
      // Announced when the answer changed, and also when what the screens say about it did: an old answer became
      // current, or a rate-limit wait began or ended. Otherwise their "as of" or rate-limit line would linger.
      const waitsNow = owner !== null && limits.has(owner);
      const isOld = now() - at > SHOW_AGE_MS;
      if (JSON.stringify(previous?.value ?? null) !== JSON.stringify(value) || wasOld !== isOld || waitedBefore !== waitsNow) onChange(name);
      if (readiness && toCheck.length) track(checkReadiness(name, toCheck).catch((error) => log(`hares: readiness for ${name}'s pull requests failed: ${error.message}`)));
      return value;
    })();
    refreshing.set(name, run);
    const done = () => refreshing.delete(name);
    run.then(done, done);
    return track(run);
  }

  /** Starts a background refresh; its failure is logged, never thrown at whoever asked for the board. */
  function kick(repository) {
    refresh(repository).catch((error) => log(`hares: refreshing ${repository.name} from GitHub failed: ${error.message}`));
  }

  /**
   * A repository's answer: the stored one at once (refreshed in the background once it is a minute old), else a read
   * now. fresh always reads now; cachedOnly never waits, and answers null while the first read is still going.
   */
  async function repoBoard(repository, { fresh = false, cachedOnly = false } = {}) {
    if (fresh) return refresh(repository);
    const entry = snapshots.get(repository.name);
    if (entry) {
      if (now() - entry.readAt >= STALE_MS) kick(repository);
      return entry.value;
    }
    if (cachedOnly) {
      kick(repository);
      return null;
    }
    return refresh(repository);
  }

  /** Refreshes every repository whose answer is older than the loop's pace. */
  function tick(active = false) {
    const every = active ? REFRESH_ACTIVE_MS : REFRESH_IDLE_MS;
    for (const repository of repositories()) {
      const entry = snapshots.get(repository.name);
      if (!entry || now() - entry.readAt >= every) kick(repository);
    }
  }

  return {
    /**
     * Runs the refresh loop: a first pass now (a warm restart is brought up to date at once), then a look every 15 s.
     * active says whether someone has the app open. Returns a stop function.
     */
    start({ active = () => false } = {}) {
      tick(active());
      const timer = setInterval(() => tick(active()), TICK_MS);
      timer.unref();
      return () => clearInterval(timer);
    },

    /** One pass of the loop, as its timer runs it. */
    tick,

    /** Reads every repository from GitHub now (a person's refresh); resolves once each has answered. */
    async refreshAll() {
      await Promise.all(repositories().map((repository) => refresh(repository)));
    },

    /** Resolves once no refresh or readiness check is still running. */
    async idle() {
      while (background.size) await Promise.all([...background].map((promise) => promise.catch(() => null)));
    },

    /**
     * How current the answers are, for the screens: the repositories with no answer yet (still loading), the time the
     * oldest was current when that is over three minutes ago, and when GitHub's rate limit lets ħares read again.
     */
    async freshness() {
      const loading = [];
      let oldest = null;
      let limited = null;
      for (const repository of repositories()) {
        const entry = snapshots.get(repository.name);
        if (!entry) loading.push(repository.name);
        else if (oldest === null || entry.at < oldest) oldest = entry.at;
        const until = await limitedUntil(repository);
        if (until !== null && (limited === null || until > limited)) limited = until;
      }
      return {
        loading,
        asOf: oldest !== null && now() - oldest > SHOW_AGE_MS ? new Date(oldest).toISOString() : null,
        rateLimitedUntil: limited === null ? null : new Date(limited).toISOString(),
      };
    },

    /**
     * Each owner of a configured repository, with whether it has a token of its own, falls back to the default one or
     * has none, and its repositories. A repository whose owner can't be worked out is listed with its reason.
     */
    async tokenStatus() {
      const owners = new Map();
      const unknown = [];
      for (const repository of repositories()) {
        try {
          const owner = (await slugForRepository(repository)).split("/")[0];
          const key = owner.toLowerCase();
          if (!owners.has(key)) owners.set(key, { owner, status: tokenSource(stateDir, owner), repos: [] });
          owners.get(key).repos.push(repository.name);
        } catch (error) {
          unknown.push({ repo: repository.name, reason: error.message });
        }
      }
      return { owners: [...owners.values()].sort((a, b) => a.owner.localeCompare(b.owner)), unknown };
    },

    /** Every configured repository's board; one repository's failure shows on its own card. */
    async board(options = {}) {
      const repos = await Promise.all(repositories().map(async (repository) => ({ name: repository.name, ...(await repoBoard(repository, options)) })));
      return { repos, mainRed: repos.filter((repo) => repo.actions?.main?.red).map((repo) => repo.name), generatedAt: new Date(now()).toISOString() };
    },

    /** One repository's open pull requests, grouped; null with cachedOnly while its first read is still going. */
    async listPrs(repo, options = {}) {
      const board = await repoBoard(repositoryNamed(repo), options);
      if (board === null) return null;
      if (board.error) throw new HttpError(502, board.error);
      if (board.pulls.error) throw new HttpError(502, board.pulls.error);
      return { repo, ...board.pulls };
    },

    /** One repository's open issues; null with cachedOnly while its first read is still going. */
    async listIssues(repo, options = {}) {
      const board = await repoBoard(repositoryNamed(repo), options);
      if (board === null) return null;
      if (board.error) throw new HttpError(502, board.error);
      if (board.issues.error) throw new HttpError(502, board.issues.error);
      return { repo, ...board.issues };
    },

    /** Recent runs and whether the default branch is red; null with cachedOnly while its first read is still going. */
    async ci(repo, options = {}) {
      const board = await repoBoard(repositoryNamed(repo), options);
      if (board === null) return null;
      if (board.error) throw new HttpError(502, board.error);
      if (board.actions.error) throw new HttpError(502, board.actions.error);
      return { repo, slug: board.slug, ...board.actions };
    },

    /**
     * A pull request in full: sanitized description and comments, review threads, reviews, checks, readiness, the issues
     * it closes and a link to its files on github.com (hares has no diff viewer).
     */
    async prDetail(repo, number, { sessionId = null, fresh = false } = {}) {
      if (!Number.isSafeInteger(number) || number <= 0) throw new HttpError(400, "The pull request number must be a positive whole number.");
      const repository = repositoryNamed(repo);
      return cached(`pr:${repo}#${number}:${sessionId ?? ""}`, { fresh }, async () => {
        let client;
        try {
          client = await clientFor(repository);
        } catch (error) {
          if (error instanceof GithubUnavailable) throw new HttpError(503, error.message);
          throw error;
        }
        const read = async (promise) => {
          try {
            return await promise;
          } catch (error) {
            if (error.status === 404) throw new HttpError(404, "No such pull request.");
            throw new HttpError(502, `${error.message}.`);
          }
        };
        const pull = await read(client.get(`pulls/${number}`, { accept: HTML }));
        const [issueComments, reviewComments, reviews, checks, states, files] = await Promise.all([
          read(client.getAll(`issues/${number}/comments?per_page=100`, null, { accept: HTML })),
          read(client.getAll(`pulls/${number}/comments?per_page=100`, null, { accept: HTML })),
          read(client.getAll(`pulls/${number}/reviews?per_page=100`, null, { accept: HTML })),
          checksFor(client, pull.head.sha).catch((error) => ({ state: "unknown", checks: [], failing: [], pending: [], error: `${error.message}.` })),
          threadStates(client, number),
          // The files list is a convenience beside the link to GitHub's own view, so it never fails the detail.
          client.getAll(`pulls/${number}/files?per_page=100`).catch(() => null),
        ]);
        let ready = null;
        if (readiness) {
          try {
            ready = await readiness.forPr({ repo, number, sessionId });
          } catch (error) {
            ready = { ready: false, checks: [], error: error.message };
          }
        }
        const threads = applyThreadStates(groupThreads(reviewComments), states?.nodes ?? null);
        // Counted from every GraphQL thread, which includes any REST didn't group; null when GraphQL can't say.
        const unresolvedThreads = states && states.complete ? states.nodes.filter((node) => node.isResolved === false).length : null;
        const closes = closingIssues(pull.body, client.slug);
        return {
          repo, number, slug: client.slug, title: pull.title, url: pull.html_url, state: pull.state, merged: pull.merged === true, draft: pull.draft === true,
          author: person(pull.user), branch: pull.head.ref, baseRef: pull.base.ref, headSha: pull.head.sha, mergeable: pull.mergeable ?? null,
          bodyHtml: sanitizeHtml(pull.body_html), bodyIsEmpty: !String(pull.body ?? pull.body_html ?? "").trim(),
          comments: issueComments.map((comment) => ({ id: comment.id, author: person(comment.user), createdAt: comment.created_at, url: comment.html_url, bodyHtml: sanitizeHtml(comment.body_html) })),
          threads, unresolvedThreads,
          reviews: reviews.map((review) => ({ id: review.id, author: person(review.user), state: review.state, submittedAt: review.submitted_at ?? null, url: review.html_url, bodyHtml: sanitizeHtml(review.body_html) })),
          checks, readiness: ready,
          closes: closes.map((issue) => ({ number: issue, url: `https://github.com/${client.slug}/issues/${issue}` })),
          filesUrl: `https://github.com/${client.slug}/pull/${number}/files`,
          files: (files ?? []).map((file) => ({ path: file.filename, additions: file.additions ?? 0, deletions: file.deletions ?? 0 })),
          changedFiles: pull.changed_files ?? (files ?? []).length,
          additions: pull.additions ?? null, deletions: pull.deletions ?? null,
        };
      });
    },

    /** One issue in full: its sanitised description, labels and conversation. A pull request's number is refused here. */
    async issueDetail(repo, number, { fresh = false } = {}) {
      if (!Number.isSafeInteger(number) || number <= 0) throw new HttpError(400, "The issue number must be a positive whole number.");
      const repository = repositoryNamed(repo);
      return cached(`issue:${repo}#${number}`, { fresh }, async () => {
        let client;
        try {
          client = await clientFor(repository);
        } catch (error) {
          if (error instanceof GithubUnavailable) throw new HttpError(503, error.message);
          throw error;
        }
        const read = async (promise) => {
          try {
            return await promise;
          } catch (error) {
            if (error.status === 404 || error.status === 410) throw new HttpError(404, "No such issue.");
            throw new HttpError(502, `${error.message}.`);
          }
        };
        const issue = await read(client.get(`issues/${number}`, { accept: HTML }));
        if (issue.pull_request) throw new HttpError(404, "That number is a pull request, not an issue.");
        const comments = await read(client.getAll(`issues/${number}/comments?per_page=100`, null, { accept: HTML }));
        return {
          repo, number, title: issue.title, url: issue.html_url, state: issue.state, author: person(issue.user), createdAt: issue.created_at ?? null,
          labels: (issue.labels ?? []).map((label) => (typeof label === "string" ? label : label.name)),
          bodyHtml: sanitizeHtml(issue.body_html),
          comments: comments.map((comment) => ({ id: comment.id, author: person(comment.user), createdAt: comment.created_at, url: comment.html_url, bodyHtml: sanitizeHtml(comment.body_html) })),
        };
      });
    },

    /** The labels a repository has, for a new issue. */
    async labels(repo, options = {}) {
      const repository = repositoryNamed(repo);
      return cached(`labels:${repo}`, options, async () => {
        const client = await clientFor(repository).catch((error) => {
          throw error instanceof GithubUnavailable ? new HttpError(503, error.message) : error;
        });
        try {
          return (await client.getAll("labels?per_page=100")).map((label) => ({ name: String(label.name), color: /^[0-9a-f]{6}$/i.test(label.color ?? "") ? label.color : null }));
        } catch (error) {
          throw new HttpError(502, `${error.message}.`);
        }
      });
    },

    /**
     * The pull request whose head branch is exactly this branch (an open one first), or null. Used to link a session to
     * the pull request it made; a branch that merely looks similar never matches.
     */
    async prForBranch(repo, branch, options = {}) {
      if (typeof branch !== "string" || !branch || branch.length > 250 || /[\s\x00-\x1f]/.test(branch)) return null;
      const repository = repositoryNamed(repo);
      return cached(`branch:${repo}:${branch}`, options, async () => {
        const client = await clientFor(repository);
        const owner = client.slug.split("/")[0];
        const found = await client.get(`pulls?state=all&head=${encodeURIComponent(owner + ":" + branch)}&sort=updated&direction=desc&per_page=10`);
        const matches = found.filter((pull) => pull.head?.ref === branch && pull.head?.repo?.full_name?.toLowerCase() === client.slug.toLowerCase());
        const pull = matches.find((entry) => entry.state === "open") ?? matches[0];
        if (!pull) return null;
        return { repo, number: pull.number, url: pull.html_url, title: pull.title, state: pull.state, merged: Boolean(pull.merged_at), draft: pull.draft === true, headSha: pull.head.sha };
      });
    },
  };
}

/** The Actions run behind a failed check (its URL is …/actions/runs/<id>/job/<job>), for "rerun failed jobs"; null when none. */
export function failedWorkflowRun(checks) {
  for (const check of checks) {
    if (check.status !== "completed" || !RED.has(check.conclusion)) continue;
    const id = /\/actions\/runs\/(\d+)/.exec(String(check.url ?? ""))?.[1];
    if (id) return Number(id);
  }
  return null;
}

/** Puts GraphQL's resolved and outdated state on each thread, matched by the first comment's REST id; without it a thread is unresolved. */
export function applyThreadStates(threads, nodes) {
  if (!nodes) return threads;
  const byFirstComment = new Map(nodes.map((node) => [node.comments?.nodes?.[0]?.databaseId, node]));
  return threads.map((thread) => {
    const node = byFirstComment.get(thread.id);
    return node ? { ...thread, resolved: node.isResolved === true, outdated: node.isOutdated === true } : thread;
  });
}

/** Review comments as threads: a root (no in_reply_to_id) and its replies in time order. */
export function groupThreads(comments) {
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  const rootOf = (comment) => {
    let current = comment;
    for (let hops = 0; current.in_reply_to_id && byId.has(current.in_reply_to_id) && hops < 100; hops += 1) current = byId.get(current.in_reply_to_id);
    return current;
  };
  const threads = new Map();
  for (const comment of [...comments].sort((a, b) => a.id - b.id)) {
    const root = rootOf(comment);
    if (!threads.has(root.id)) threads.set(root.id, { id: root.id, path: root.path ?? null, line: root.line ?? root.original_line ?? null, resolved: false, outdated: root.position === null, comments: [] });
    threads.get(root.id).comments.push({ id: comment.id, author: person(comment.user), createdAt: comment.created_at, url: comment.html_url, bodyHtml: sanitizeHtml(comment.body_html) });
  }
  return [...threads.values()];
}
