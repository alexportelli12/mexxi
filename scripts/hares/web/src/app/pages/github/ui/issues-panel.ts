import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { now } from '../../../core/clock';
import { Icon } from '../../../ui/icon';
import { Skeleton } from '../../../ui/skeleton';
import { showSkeleton } from '../freshness-logic';
import { GithubApi } from '../github-api';
import { ISSUE_FILTERS, countIssues, filterIssues, groupByRepo, isBlocker, issueMeta, issuesSummary, namesList, quietRepos, type IssueFilter } from '../issue-logic';
import type { Issue, RepoIssues } from '../models';
import { GhFreshness } from './gh-freshness';
import { GhTabs } from './gh-tabs';

let panels = 0;

/**
 * Open issues across every configured repo. As a page it groups them by repo under filter chips, and names the
 * repos with none (or that GitHub couldn't answer for); as the desktop column beside the pull requests it is one
 * flat list with the repo in each line. Each issue opens its own page in ħares.
 */
@Component({
  selector: 'hares-issues-panel',
  imports: [NgTemplateOutlet, RouterLink, GhFreshness, GhTabs, Icon, Skeleton],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section [attr.aria-labelledby]="headingId" class="flex flex-col">
      <div class="top" [class.gh-d]="mode() === 'page'">
        @if (mode() === 'page') {
          <h1 [id]="headingId" class="gh-h1">Issues</h1>
          <a class="gh-btn" routerLink="/issues/new">New issue</a>
        } @else {
          <h2 [id]="headingId" class="gh-h1">Issues</h2>
        }
      </div>
      <!-- On the page only: beside the pull requests, the column shares that page's row. -->
      @if (mode() === 'page') { <hares-gh-freshness /> }

      @if (error()) {
        <div class="gh-notice" role="alert"><span>Couldn’t load issues. {{ error() }}</span><button type="button" class="gh-btn" (click)="load()">Try again</button></div>
      }
      <label class="search">
        <hares-icon name="search" [size]="20" />
        <span class="gh-sr">Search issues</span>
        <input type="search" placeholder="Search every repo" [value]="query()" (input)="query.set(text($event))" />
      </label>
      @if (mode() === 'page') {
        <hares-gh-tabs class="chips" [items]="tabs()" [selected]="filter()" label="Show" panelId="issues-list" (picked)="filter.set($any($event))" />
      }
      @if (skeleton() && !error()) {
        <hares-skeleton class="list" shape="issues" [count]="5" />
      } @else if (!skeleton()) {
        <p class="summary gh-faint">{{ summary() }}</p>
        @if (quiet().none.length || quiet().unavailable.length) {
          <details class="quiet">
            <summary>{{ quietLine() }}<hares-icon name="down" [size]="18" /></summary>
            @if (quiet().none.length) { <p>No open issues: {{ names(quiet().none) }}.</p> }
            @for (entry of quiet().unavailable; track entry.repo) { <p>{{ entry.repo }} couldn’t be read: {{ entry.reason }}</p> }
          </details>
        }
        <div id="issues-list" role="tabpanel" class="list" [class.page]="mode() === 'page'">
          @if (visible().length === 0) { <p class="gh-empty">No issues match.</p> }
          @if (mode() === 'page') {
            @for (group of groups(); track group.repo) {
              <section class="group">
                <div class="gh-sub"><h2 class="gh-h2">{{ group.repo }}</h2><span class="gh-faint">{{ group.issues.length }} open</span></div>
                @for (issue of group.issues; track issue.number) { <ng-container [ngTemplateOutlet]="item" [ngTemplateOutletContext]="{ issue }" /> }
              </section>
            }
          } @else {
            @for (issue of visible(); track issue.repo + '#' + issue.number) { <ng-container [ngTemplateOutlet]="item" [ngTemplateOutletContext]="{ issue }" /> }
          }
        </div>
      }
    </section>

    <ng-template #item let-issue="issue">
      <a class="item" [routerLink]="['/issues', issue.repo, issue.number]">
        <span class="text">
          <span class="name">{{ issue.title }}</span>
          <span class="line" [class]="tone(issue)">{{ meta(issue) }}@if (issue.session) { <span class="live"><span class="dot" aria-hidden="true"></span>Session running</span> }</span>
        </span>
        <hares-icon class="chev" name="chevron" [size]="18" />
      </a>
    </ng-template>
  `,
})
export class IssuesPanel {
  private readonly api = inject(GithubApi);
  readonly mode = input<'page' | 'column'>('page');
  protected readonly headingId = `issues-heading-${++panels}`;
  private readonly answer = signal<{ issues: Issue[]; repos: RepoIssues[] } | null>(this.api.cached('issues'));
  protected readonly issues = computed(() => this.answer()?.issues ?? null);
  protected readonly error = signal<string | null>(null);
  protected readonly query = signal('');
  protected readonly filter = signal<IssueFilter>('all');

  /** A skeleton only while nothing has ever loaded; after that the last list stays while it reloads. */
  protected readonly skeleton = computed(() => showSkeleton(this.issues()?.length ?? null, this.api.freshness()));
  protected readonly summary = computed(() => issuesSummary(this.issues() ?? []));
  protected readonly quiet = computed(() => quietRepos(this.answer()?.repos ?? []));
  protected readonly quietLine = computed(() => {
    const { none, unavailable } = this.quiet();
    const parts = [];
    if (none.length) parts.push(`${none.length} ${none.length === 1 ? 'repo has' : 'repos have'} no open issues`);
    if (unavailable.length) parts.push(`${unavailable.length} couldn’t be read`);
    return parts.join(', ');
  });
  protected readonly tabs = computed(() => ISSUE_FILTERS.map((f) => ({ key: f.key, label: f.label, count: countIssues(this.issues() ?? [], f.key) })));
  protected readonly visible = computed(() => filterIssues(this.issues() ?? [], this.mode() === 'page' ? this.filter() : 'all', this.query()));
  protected readonly groups = computed(() => groupByRepo(this.visible()));
  protected readonly names = namesList;

  constructor() {
    void this.load();
    this.api.changed.pipe(takeUntilDestroyed()).subscribe(() => void this.load());
  }

  protected text(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  /** The number and labels; a running session has its own mark after them. */
  protected meta(issue: Issue): string {
    return issueMeta({ ...issue, session: null }, now(), this.mode() === 'column');
  }

  protected tone(issue: Issue): string {
    return isBlocker(issue) ? 'line blocker' : 'line';
  }

  protected async load(): Promise<void> {
    this.error.set(null);
    try {
      this.answer.set(await this.api.issues());
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Try again.');
    }
  }
}
