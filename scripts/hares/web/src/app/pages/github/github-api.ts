import { Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';
import type { CiRepo, GithubFreshness, Issue, IssueDetail, Label, PrDetail, PrSummary, RepoIssues, ReviewAgent, ReviewAgentId, ReviewEvent, SessionAsk } from './models';

/*
 * The server contract for the GitHub screens. Every call is same-origin JSON; a failure answers
 * { error: string } with a 4xx or 5xx status. Types are in ./models.ts. Repos are the configured
 * repo names (the path segment is URL-encoded); "n" is the pull request number.
 *
 * Reads (the read-only token). The three lists answer at once from what the server last read from GitHub, which it
 * refreshes in the background; each carries github: GithubFreshness (repos still loading, an old answer's time, a
 * rate-limit wait). A repo whose answer changed is named by a "github" event on the live stream (core/live.ts).
 *   GET  /api/prs                      -> { prs: PrSummary[], github }      open pull requests of every configured repo, newest first,
 *                                         each with its "groups" (review | ready | failing | bumps)
 *   GET  /api/prs/:repo/:n             -> { pr: PrDetail }                  description, threads, checks, files, readiness, linked session
 *   GET  /api/issues                   -> { issues: Issue[], repos: RepoIssues[], github }  open issues (no pull requests), newest first, and for every
 *                                         configured repo how many it has or why it couldn't be read
 *   GET  /api/issues/:repo/:n          -> { issue: IssueDetail }            description, labels, comments and the linked session
 *   GET  /api/repos/:repo/labels       -> { labels: Label[] }               the labels a new issue can take
 *   GET  /api/ci                       -> { repos: CiRepo[], github }       every configured repo: its newest default-branch run and history,
 *                                         or status no-workflows / unavailable with the reason
 *   GET  /api/image?u=<url>            an image from a description, fetched by the server with the token (never sent here)
 *   POST /api/markdown                 { text } -> { html }                a preview, rendered as session messages are
 *   GET  /api/agents                   -> { agents: ReviewAgent[] }         Claude Code, Codex, OpenCode and Antigravity: installed here, and
 *                                         whether each can review (reason when not)
 *
 *   POST /api/github/refresh           {}  -> { github }                    reads every repo from GitHub now (pull to refresh); a read, so a POST only to keep it same-origin
 *
 * Writes (a person in the web app only; each is audited, none is offered over MCP):
 *   POST /api/prs/:repo/:n/review      { event: 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE', body: string, startSession?: boolean }
 *                                      -> { ok: true, session?: { id: string } }   a session is started with ask "review-comments" when asked
 *   POST /api/prs/:repo/:n/merge       { headSha: string, method: 'squash' }
 *                                      -> { ok: true }        409 { error } when the head moved since the person saw headSha
 *   POST /api/prs/:repo/:n/reply       { threadId: number, body: string }   -> { ok: true }   threadId is Thread.id
 *   POST /api/prs/:repo/:n/comment     { body: string }                     -> { ok: true }   a conversation comment
 *   POST /api/ci/:repo/:runId/rerun    {}                                   -> { ok: true }   rerun failed jobs
 *   POST /api/issues                   { repo, title, body, labels: string[], startSession?: boolean }
 *                                      -> { issue: { number, url }, session?: { id }, sessionError? }   audited; MCP has no such tool;
 *                                         a start that fails after the issue opened comes back as sessionError, still 201
 *   POST /api/issues/:repo/:n/comment  { body: string }                     -> { ok: true }
 *   POST /api/prs/:repo/:n/agent-review { agent: ReviewAgentId, note?: string, clientId?: uuid }
 *                                      -> { session: { id: string } }       a review worktree, then the agent in a new herdr pane; 409 when
 *                                         that agent isn't available here
 *   POST /api/sessions                 { kind: 'issue', repo, issue: number }
 *                                      | { kind: 'pr', repo, pr: number, ask?: SessionAsk }
 *                                      -> { session: { id: string } }       always a new herdr pane
 *
 * Timestamps are ISO 8601. HTML fields (bodyHtml) are sanitised on the server; the app still
 * renders them through Angular's sanitiser.
 */

/** A failed request: the status and the server's own words. */
export class GithubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GithubApiError';
  }
}

const pr = (repo: string, n: number) => `/api/prs/${encodeURIComponent(repo)}/${n}`;

@Injectable({ providedIn: 'root' })
export class GithubApi {
  /**
   * The last answer of each list, so a tab you come back to shows what it showed (at the same height, so its scroll
   * place can be restored) while it reloads. Stale for a moment, never invented.
   */
  private readonly last = new Map<string, unknown>();
  /** How current the last list read was; null before the first, or from a server that doesn't say. */
  readonly freshness = signal<GithubFreshness | null>(null);
  /** True while a refresh the person asked for is running. */
  readonly refreshing = signal(false);
  /** Why the last refresh the person asked for failed, in the server's words; null once one works. */
  readonly refreshError = signal<string | null>(null);
  /** Fires when GitHub data may have changed (a live "github" event, or a refresh): an open list reloads. */
  readonly changed = new Subject<void>();

  /** The last list read for `key` (prs, issues, ci), or null before the first. */
  cached<T>(key: 'prs' | 'issues' | 'ci'): T | null {
    return (this.last.get(key) as T | undefined) ?? null;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new GithubApiError(0, "Can’t reach the server.");
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      throw new GithubApiError(response.status, (parsed as { error?: string } | null)?.error ?? `The server answered ${response.status}.`);
    }
    return parsed as T;
  }

  async prs(): Promise<PrSummary[]> {
    const answer = await this.call<{ prs: PrSummary[]; github?: GithubFreshness }>('GET', '/api/prs');
    this.noteFreshness(answer.github);
    this.last.set('prs', answer.prs);
    return answer.prs;
  }

  /** Asks the server to read every repo from GitHub now, then has the open list reload. A press while one runs is ignored. */
  async refresh(): Promise<void> {
    if (this.refreshing()) return;
    this.refreshing.set(true);
    this.refreshError.set(null);
    try {
      this.noteFreshness((await this.call<{ github?: GithubFreshness }>('POST', '/api/github/refresh', {})).github);
    } catch (error) {
      this.refreshError.set(error instanceof Error ? error.message : 'The refresh didn’t work.');
    } finally {
      this.refreshing.set(false);
      this.changed.next();
    }
  }

  private noteFreshness(freshness: GithubFreshness | undefined): void {
    this.freshness.set(freshness ?? null);
  }

  async pr(repo: string, n: number): Promise<PrDetail> {
    return (await this.call<{ pr: PrDetail }>('GET', pr(repo, n))).pr;
  }

  async issues(): Promise<{ issues: Issue[]; repos: RepoIssues[] }> {
    const answer = await this.call<{ issues: Issue[]; repos?: RepoIssues[]; github?: GithubFreshness }>('GET', '/api/issues');
    this.noteFreshness(answer.github);
    const list = { issues: answer.issues, repos: answer.repos ?? [] };
    this.last.set('issues', list);
    return list;
  }

  async issue(repo: string, n: number): Promise<IssueDetail> {
    return (await this.call<{ issue: IssueDetail }>('GET', `/api/issues/${encodeURIComponent(repo)}/${n}`)).issue;
  }

  async labels(repo: string): Promise<Label[]> {
    return (await this.call<{ labels: Label[] }>('GET', `/api/repos/${encodeURIComponent(repo)}/labels`)).labels;
  }

  async preview(text: string): Promise<string> {
    return (await this.call<{ html: string }>('POST', '/api/markdown', { text })).html;
  }

  /** sessionError: the issue was opened but its session didn't start, in the server's words. */
  createIssue(input: { repo: string; title: string; body: string; labels: string[]; startSession: boolean }): Promise<{ issue: { number: number; url: string | null }; session?: { id: string }; sessionError?: string }> {
    return this.call('POST', '/api/issues', input);
  }

  commentOnIssue(repo: string, n: number, body: string): Promise<unknown> {
    return this.call('POST', `/api/issues/${encodeURIComponent(repo)}/${n}/comment`, { body });
  }

  async ci(): Promise<CiRepo[]> {
    const answer = await this.call<{ repos: CiRepo[]; github?: GithubFreshness }>('GET', '/api/ci');
    this.noteFreshness(answer.github);
    this.last.set('ci', answer.repos);
    return answer.repos;
  }

  review(repo: string, n: number, input: { event: ReviewEvent; body: string; startSession: boolean }): Promise<{ session?: { id: string } }> {
    return this.call('POST', `${pr(repo, n)}/review`, input);
  }

  /** Squash-merges after the person confirmed headSha; the server refuses with 409 when the head moved. */
  merge(repo: string, n: number, headSha: string): Promise<unknown> {
    return this.call('POST', `${pr(repo, n)}/merge`, { headSha, method: 'squash' });
  }

  reply(repo: string, n: number, threadId: number, body: string): Promise<unknown> {
    return this.call('POST', `${pr(repo, n)}/reply`, { threadId, body });
  }

  comment(repo: string, n: number, body: string): Promise<unknown> {
    return this.call('POST', `${pr(repo, n)}/comment`, { body });
  }

  rerun(repo: string, runId: number): Promise<unknown> {
    return this.call('POST', `/api/ci/${encodeURIComponent(repo)}/${runId}/rerun`, {});
  }

  async reviewAgents(): Promise<ReviewAgent[]> {
    return (await this.call<{ agents: ReviewAgent[] }>('GET', '/api/agents')).agents;
  }

  /** Starts an agent's review of the pull request; returns the new session's id. clientId makes a retry start it once. */
  async startAgentReview(repo: string, n: number, input: { agent: ReviewAgentId; note?: string; clientId: string }): Promise<string> {
    return (await this.call<{ session: { id: string } }>('POST', `${pr(repo, n)}/agent-review`, input)).session.id;
  }

  async startFromIssue(repo: string, issue: number): Promise<string> {
    return (await this.call<{ session: { id: string } }>('POST', '/api/sessions', { kind: 'issue', repo, issue })).session.id;
  }

  async startFromPr(repo: string, prNumber: number, ask?: SessionAsk): Promise<string> {
    return (await this.call<{ session: { id: string } }>('POST', '/api/sessions', { kind: 'pr', repo, pr: prNumber, ask })).session.id;
  }
}
