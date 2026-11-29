import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { now } from '../../core/clock';
import { Icon } from '../../ui/icon';
import { Skeleton } from '../../ui/skeleton';
import { StartButton } from '../../ui/start-button';
import { TopBar } from '../../ui/top-bar';
import { historyAria, paddedHistory, progress, repoState, runLine, runWhen, shortLine, sortRepos, summarise, tally } from './ci-logic';
import { showSkeleton } from './freshness-logic';
import { GithubApi } from './github-api';
import { namesList } from './issue-logic';
import type { CiRepo } from './models';
import { GhFreshness } from './ui/gh-freshness';
import { PullRefresh } from './ui/pull-refresh';

/**
 * How each configured repo's default branch is doing: a headline, a bar like Now's, then the repos, failing first,
 * with what to do about a red one. Repos with no workflows fold into one line, and so do repos GitHub couldn't
 * answer for, so every configured repo is accounted for and none reads as green without a run behind it.
 */
@Component({
  selector: 'hares-ci-page',
  imports: [GhFreshness, Icon, PullRefresh, RouterLink, Skeleton, StartButton, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-top-bar title="CI" [heading]="false">
      <hares-start-button actions />
    </hares-top-bar>
    <div class="gh-page" haresPullRefresh>
      @if (skeleton() && !error()) {
        <hares-skeleton shape="heading" />
        <hares-skeleton class="top" shape="ci" [count]="5" />
      } @else {
        <header>
          <h1 class="big">{{ summary().headline }}</h1>
          @if (lede()) { <p class="gh-lede">{{ lede() }}</p> }
          @if (bar().length) {
            <div class="bar" role="img" [attr.aria-label]="barLabel()">
              @for (seg of bar(); track seg.name) { <span [class]="'seg ' + seg.name"><b>{{ seg.count }}</b>{{ seg.word }}</span> }
            </div>
          }
        </header>
      }
      <hares-gh-freshness />

      @if (error()) {
        <div class="gh-notice" role="alert"><span>Couldn’t load CI. {{ error() }}</span><button type="button" class="gh-btn" (click)="load()">Try again</button></div>
      }
      @if (actionNote()) { <p class="gh-faint note" role="status">{{ actionNote() }}</p> }
      @if (actionError()) { <p class="gh-err" role="alert">{{ actionError() }}</p> }

      @if (!skeleton()) {
        @if (rows().length) {
          <div class="gh-sub gh-m top"><h2 class="gh-h2">Main branch</h2><span class="gh-faint">Last 10 runs</span></div>
          <div class="cols gh-d gh-faint"><span>Repo</span><span>Latest run on main</span><span>Last 20 runs</span><span></span></div>
          @for (row of rows(); track row.repo.repo) {
            <article class="row" [class.red]="row.state === 'failing'">
              <h2 class="name">{{ row.repo.repo }}</h2>
              <div class="latest">
                <span class="line gh-m" [class]="'line gh-m ' + row.state">{{ row.short }}</span>
                @if (row.repo.latest; as run) {
                  <span class="line gh-d" [class]="'line gh-d ' + row.state"><span class="dot" aria-hidden="true"></span>{{ row.line }}</span>
                  <span class="gh-faint gh-d">{{ row.when }}</span>
                  @if (row.progress !== null) {
                    <progress class="prog" max="100" [value]="row.progress" [attr.aria-label]="run.jobsDone + ' of ' + run.jobsTotal + ' jobs done'"></progress>
                  }
                } @else {
                  <span class="line idle gh-d">No run on the default branch yet</span>
                }
              </div>
              <span class="hist" role="img" [attr.aria-label]="row.historyAria">@for (cell of row.history; track $index) { <span [class]="cell"></span> }</span>
              <div class="acts">
                @if (row.state === 'failing' && row.repo.latest; as run) {
                  <button type="button" class="gh-btn" [disabled]="busy() === run.id" (click)="rerun(row.repo.repo, run.id)"><span class="gh-m">Rerun failed jobs</span><span class="gh-d">Rerun failed</span></button>
                  <a class="gh-btn primary" routerLink="/start" [queryParams]="{ repo: row.repo.repo, ask: 'failing-check' }">Fix in a session</a>
                } @else if (row.repo.latest; as run) {
                  <a class="gh-d open" [href]="run.url" target="_blank" rel="noopener noreferrer">Open run<span class="gh-sr"> for {{ row.repo.repo }}</span></a>
                }
              </div>
            </article>
          }
        }
        @if (unreadable().length) {
          <details class="fold">
            <summary>{{ unreadable().length }} {{ unreadable().length === 1 ? 'repo' : 'repos' }} couldn’t be read: {{ names(unreadableNames()) }}<hares-icon name="down" [size]="18" /></summary>
            @for (repo of unreadable(); track repo.repo) { <p>{{ repo.repo }}: {{ repo.reason }}</p> }
          </details>
        }
        @if (withoutWorkflows().length) {
          <details class="fold">
            <summary>{{ withoutWorkflows().length }} {{ withoutWorkflows().length === 1 ? 'repo has' : 'repos have' }} no workflows: {{ names(withoutWorkflows()) }}<hares-icon name="down" [size]="18" /></summary>
            <p>Add a workflow under .github/workflows in a repo to see its runs here.</p>
          </details>
        }
        @if (!repos()!.length) { <p class="gh-empty">No repos are configured. Add some in config.json.</p> }
      }
    </div>
  `,
})
export class CiPage {
  private readonly api = inject(GithubApi);
  protected readonly repos = signal<CiRepo[] | null>(this.api.cached('ci'));
  protected readonly error = signal<string | null>(null);
  protected readonly actionError = signal<string | null>(null);
  protected readonly actionNote = signal<string | null>(null);
  protected readonly busy = signal<number | null>(null);
  protected readonly names = namesList;

  /** A skeleton only while nothing has ever loaded; after that the last answer stays while it reloads. */
  protected readonly skeleton = computed(() => showSkeleton(this.repos()?.length ?? null, this.api.freshness()));
  protected readonly summary = computed(() => summarise(this.repos() ?? [], now()));
  protected readonly lede = computed(() => [this.summary().detail, this.summary().others].filter(Boolean).join(' '));
  protected readonly bar = computed(() => {
    const counts = tally(this.repos() ?? []);
    return [
      { name: 'failing', word: 'failing', count: counts.failing },
      { name: 'running', word: 'running', count: counts.running },
      { name: 'passing', word: 'green', count: counts.passing },
    ].filter((s) => s.count > 0);
  });
  protected readonly barLabel = computed(() => `Repos: ${this.bar().map((s) => `${s.count} ${s.word}`).join(', ')}`);
  protected readonly withoutWorkflows = computed(() => (this.repos() ?? []).filter((repo) => repoState(repo) === 'none').map((repo) => repo.repo));
  protected readonly unreadable = computed(() => (this.repos() ?? []).filter((repo) => repoState(repo) === 'unknown'));
  protected readonly unreadableNames = computed(() => this.unreadable().map((repo) => repo.repo));
  protected readonly rows = computed(() => {
    const at = now();
    return sortRepos(this.repos() ?? []).filter((repo) => !['none', 'unknown'].includes(repoState(repo))).map((repo) => ({
      repo,
      state: repoState(repo),
      short: shortLine(repo, at),
      line: repo.latest ? runLine(repo.latest) : '',
      when: repo.latest ? runWhen(repo.latest, at) : '',
      progress: repo.latest ? progress(repo.latest) : null,
      history: paddedHistory(repo.history, 20),
      historyAria: historyAria(repo.history),
    }));
  });

  constructor() {
    void this.load();
    this.api.changed.pipe(takeUntilDestroyed()).subscribe(() => void this.load());
  }

  protected async load(): Promise<void> {
    this.error.set(null);
    try {
      this.repos.set(await this.api.ci());
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Try again.');
    }
  }

  protected async rerun(repo: string, runId: number): Promise<void> {
    this.actionError.set(null);
    this.actionNote.set(null);
    this.busy.set(runId);
    try {
      await this.api.rerun(repo, runId);
      this.actionNote.set(`Rerunning the failed jobs on ${repo}.`);
      await this.load();
    } catch (error) {
      this.actionError.set(error instanceof Error ? error.message : 'Could not rerun.');
    } finally {
      this.busy.set(null);
    }
  }
}
