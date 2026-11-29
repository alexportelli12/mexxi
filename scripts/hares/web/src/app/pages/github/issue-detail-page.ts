import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { now } from '../../core/clock';
import { relativeTime } from '../../core/time';
import { Skeleton } from '../../ui/skeleton';
import { TopBar } from '../../ui/top-bar';
import { buildCommand } from '../../words';
import { GithubApi } from './github-api';
import type { IssueDetail } from './models';
import { Prose } from './ui/prose';

/**
 * One issue inside ħares: its description, labels and comments, a box to comment, and Start with the build command (or the session
 * already working on it). A link goes to it on GitHub.
 */
@Component({
  selector: 'hares-issue-detail-page',
  imports: [Prose, RouterLink, Skeleton, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-top-bar [title]="repo() + ' #' + n()" back="/issues" backLabel="Back to issues" [heading]="false">
      @if (issue(); as i) { <a actions class="inline-flex min-h-11 items-center px-2 text-[15px] text-muted no-underline" [href]="i.url" target="_blank" rel="noopener noreferrer">GitHub</a> }
    </hares-top-bar>
    <div class="gh-page">
      @if (error()) {
        <div class="gh-notice" role="alert"><span>Couldn’t load this issue. {{ error() }}</span><button type="button" class="gh-btn" (click)="reload()">Try again</button></div>
      } @else if (issue(); as i) {
        <a class="back gh-d" routerLink="/issues">Issues</a>
        <section class="intro" aria-labelledby="issue-title">
          <span class="meta">{{ i.repo }} #{{ i.number }}, opened {{ age(i.createdAt) }}{{ i.author ? ' by ' + i.author : '' }}</span>
          <h1 id="issue-title">{{ i.title }}</h1>
          @if (i.state !== 'open') { <p class="gh-faint">This issue is closed.</p> }
          @if (i.labels.length || i.session) {
            <div class="chips">
              @for (label of i.labels; track label) { <span class="label" [class.bad]="isBug(label)">{{ label }}</span> }
              @if (i.session; as session) { <a class="session" [routerLink]="['/s', session.id]"><span class="dot" [class]="session.state" aria-hidden="true"></span>Session: {{ session.title }}</a> }
            </div>
          }
        </section>
        <section class="body" aria-label="Description">
          @if (i.bodyHtml.trim()) { <hares-prose [body]="i.bodyHtml" /> } @else { <p class="gh-empty">No description.</p> }
        </section>
        <section class="comments" aria-labelledby="issue-comments">
          <div class="gh-sub"><h2 id="issue-comments" class="gh-h2">Comments</h2><span class="gh-faint">{{ i.comments.length }}</span></div>
          @for (comment of i.comments; track comment.id) {
            <article class="comment"><span class="gh-faint"><b>{{ comment.author }}</b>, {{ age(comment.createdAt) }}</span><hares-prose [body]="comment.bodyHtml" [small]="true" /></article>
          }
          @if (!i.comments.length) { <p class="gh-faint none">No comments yet.</p> }
          <form class="compose" (submit)="comment($event)">
            <label class="gh-sr" for="issue-comment">Write a comment</label>
            <textarea id="issue-comment" class="gh-area" rows="3" placeholder="Write a comment" [value]="draft()" (input)="draft.set(text($event))"></textarea>
            <button type="submit" class="gh-btn" [disabled]="busy() || !draft().trim()">Comment</button>
          </form>
          @if (actionError()) { <p class="gh-err" role="alert">{{ actionError() }}</p> }
        </section>
        <div class="barfix">
          @if (i.session; as session) {
            <a class="gh-btn primary bar-big" [routerLink]="['/s', session.id]">Open the session</a>
          } @else {
            <button type="button" class="gh-btn primary bar-big" [disabled]="busy() || i.state !== 'open'" (click)="start()">Start /{{ build }}</button>
          }
        </div>
      } @else {
        <hares-skeleton shape="detail" [count]="2" />
      }
    </div>
  `,
})
export class IssueDetailPage {
  private readonly api = inject(GithubApi);
  private readonly router = inject(Router);
  readonly repo = input.required<string>();
  readonly n = input.required<string>();
  protected readonly build = buildCommand;
  protected readonly issue = signal<IssueDetail | null>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly actionError = signal<string | null>(null);
  protected readonly draft = signal('');
  protected readonly busy = signal(false);
  protected readonly number = computed(() => Number(this.n()));
  private loads = 0;

  constructor() {
    // Arriving from New issue when the issue opened but its session didn't start.
    const startError = (this.router.getCurrentNavigation()?.extras.state as { startError?: string } | undefined)?.startError;
    if (startError) this.actionError.set(`The issue is open, but the session didn’t start: ${startError}`);
    effect(() => {
      const repo = this.repo();
      const n = this.number();
      untracked(() => void this.fetch(repo, n));
    });
  }

  protected age = (iso: string): string => relativeTime(iso, now());
  protected isBug = (label: string): boolean => /bug|blocker/i.test(label);
  protected text = (event: Event): string => (event.target as HTMLTextAreaElement).value;

  protected reload(): void {
    void this.fetch(this.repo(), this.number());
  }

  private async fetch(repo: string, n: number): Promise<void> {
    const load = ++this.loads;
    this.error.set(null);
    try {
      const issue = await this.api.issue(repo, n);
      if (load === this.loads) this.issue.set(issue);
    } catch (error) {
      if (load === this.loads) this.error.set(error instanceof Error ? error.message : 'Try again.');
    }
  }

  protected async comment(event: Event): Promise<void> {
    event.preventDefault();
    const body = this.draft().trim();
    if (!body) return;
    this.busy.set(true);
    this.actionError.set(null);
    try {
      await this.api.commentOnIssue(this.repo(), this.number(), body);
      this.draft.set('');
      this.reload();
    } catch (error) {
      this.actionError.set(error instanceof Error ? error.message : 'Could not post the comment.');
    } finally {
      this.busy.set(false);
    }
  }

  protected async start(): Promise<void> {
    this.busy.set(true);
    this.actionError.set(null);
    try {
      const id = await this.api.startFromIssue(this.repo(), this.number());
      await this.router.navigate(['/s', id]);
    } catch (error) {
      this.actionError.set(error instanceof Error ? error.message : 'Could not start a session.');
    } finally {
      this.busy.set(false);
    }
  }
}
