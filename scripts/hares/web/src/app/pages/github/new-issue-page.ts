import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { ApiService } from '../../core/api';
import type { RepoInfo } from '../../models';
import { TopBar } from '../../ui/top-bar';
import { buildCommand } from '../../words';
import { GithubApi } from './github-api';
import type { Label } from './models';
import { Prose } from './ui/prose';

/**
 * A new issue: the repo, a title, a description in Markdown with a preview, labels from the repo's own, and
 * whether to start the build command on it straight away. Opening it is a person's act in the web app, audited; no MCP tool can.
 */
@Component({
  selector: 'hares-new-issue-page',
  imports: [Prose, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-top-bar title="New issue" back="/issues" backLabel="Cancel" />
    <form class="gh-page" (submit)="create($event)">
      <h1 class="gh-h1 gh-d">New issue</h1>
      <fieldset class="field">
        <legend class="label">Repo</legend>
        <div class="gh-tabs bleed" role="radiogroup" aria-label="Repo">
          @for (repo of repos(); track repo.name) {
            <button type="button" role="radio" class="gh-chip" [attr.aria-checked]="repo.name === chosen()" (click)="chosen.set(repo.name)">{{ repo.name }}</button>
          }
        </div>
      </fieldset>
      <label class="field" for="issue-title"><span class="label">Title</span>
        <input id="issue-title" class="gh-input" autocomplete="off" maxlength="256" [value]="title()" (input)="title.set(value($event))" />
      </label>
      <div class="field">
        <div class="row"><label class="label" for="issue-body">Description</label>
          <div class="gh-tabs seg mini" role="tablist" aria-label="Write or preview">
            <button type="button" role="tab" class="gh-chip" [attr.aria-selected]="!previewing()" (click)="previewing.set(false)">Write</button>
            <button type="button" role="tab" class="gh-chip" [attr.aria-selected]="previewing()" (click)="showPreview()">Preview</button>
          </div>
        </div>
        @if (previewing()) {
          <div class="preview">@if (preview()) { <hares-prose [body]="preview()!" /> } @else { <p class="gh-faint">Nothing to preview yet.</p> }</div>
        } @else {
          <textarea id="issue-body" class="gh-area" rows="6" [value]="body()" (input)="body.set(value($event))"></textarea>
        }
        <p class="gh-faint hint">Markdown works.</p>
      </div>
      @if (labels().length) {
        <fieldset class="field">
          <legend class="label">Labels</legend>
          <div class="labels">
            @for (label of labels(); track label.name) {
              <button type="button" role="checkbox" class="gh-chip outline" [attr.aria-checked]="picked().includes(label.name)" (click)="toggle(label.name)">{{ label.name }}</button>
            }
          </div>
        </fieldset>
      }
      <label class="check"><input type="checkbox" [checked]="startNow()" (change)="startNow.set(checked($event))" />Start /{{ build }} on it right away</label>
      @if (error()) { <p class="gh-err" role="alert">{{ error() }}</p> }
      <button type="submit" class="gh-btn primary go" [disabled]="busy() || !ready()">Create issue</button>
    </form>
  `,
})
export class NewIssuePage {
  private readonly api = inject(ApiService);
  private readonly github = inject(GithubApi);
  private readonly router = inject(Router);
  protected readonly build = buildCommand;
  protected readonly repos = signal<RepoInfo[]>([]);
  protected readonly chosen = signal<string | null>(null);
  protected readonly title = signal('');
  protected readonly body = signal('');
  protected readonly previewing = signal(false);
  protected readonly preview = signal<string | null>(null);
  protected readonly labels = signal<Label[]>([]);
  protected readonly picked = signal<string[]>([]);
  protected readonly startNow = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly ready = computed(() => !!this.chosen() && !!this.title().trim());

  constructor() {
    this.api.repos().then((repos) => {
      this.repos.set(repos);
      if (!this.chosen() && repos.length) this.chosen.set(repos[0].name);
    }, (error: Error) => this.error.set(error.message));
    // The labels are the chosen repo's own; picks from another repo don't carry over.
    effect(() => {
      const repo = this.chosen();
      untracked(() => {
        this.picked.set([]);
        this.labels.set([]);
        if (repo) this.github.labels(repo).then((labels) => { if (this.chosen() === repo) this.labels.set(labels); }, () => undefined);
      });
    });
  }

  protected value = (event: Event): string => (event.target as HTMLInputElement).value;
  protected checked = (event: Event): boolean => (event.target as HTMLInputElement).checked;

  protected toggle(name: string): void {
    this.picked.update((list) => (list.includes(name) ? list.filter((entry) => entry !== name) : [...list, name]));
  }

  protected async showPreview(): Promise<void> {
    this.previewing.set(true);
    const text = this.body();
    if (!text.trim()) return this.preview.set(null);
    try {
      this.preview.set(await this.github.preview(text));
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'The preview didn’t load.');
    }
  }

  protected async create(event: Event): Promise<void> {
    event.preventDefault();
    const repo = this.chosen();
    if (!repo || !this.ready()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const created = await this.github.createIssue({ repo, title: this.title().trim(), body: this.body(), labels: this.picked(), startSession: this.startNow() });
      if (created.session) await this.router.navigate(['/s', created.session.id]);
      // Opened but not started: the issue's page says why, and its Start button tries again on the same issue.
      else await this.router.navigate(['/issues', repo, created.issue.number], { state: created.sessionError ? { startError: created.sessionError } : {} });
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'The issue wasn’t opened.');
    } finally {
      this.busy.set(false);
    }
  }
}
