import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { firstAvailable } from '../agent-review-logic';
import { GithubApi } from '../github-api';
import type { ReviewAgent, ReviewAgentId } from '../models';
import { GhSheet } from './gh-sheet';

/**
 * "Ask an agent to review": pick one of the coding agents this machine has, add an optional focus, and start. The
 * agent runs as a session in a new pane and leaves one comment review on the pull request; it changes nothing.
 * Agents that can't review here are listed, disabled, with the server's reason.
 */
@Component({
  selector: 'hares-gh-agent-review-sheet',
  imports: [GhSheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-gh-sheet [open]="open()" [heading]="'Ask an agent to review #' + number()" (closed)="dismissed.emit()">
      <!-- Focus lands here, not on the note, so opening the sheet doesn't raise a phone's keyboard. -->
      <p class="lede" tabindex="-1" autofocus>It reads the change and leaves its findings as comments on the pull request. It changes nothing.</p>
      <fieldset class="agents">
        <legend class="label">Agent</legend>
        @if (agents(); as list) {
          @for (agent of list; track agent.id) {
            <label class="agent" [class.off]="!agent.available">
              <input type="radio" name="agent-review-agent" [value]="agent.id" [checked]="chosen() === agent.id" [disabled]="!agent.available" (change)="chosen.set(agent.id)" />
              <span class="text"><span class="name">{{ agent.name }}</span>@if (agent.reason) { <span class="why">{{ agent.reason }}</span> }</span>
            </label>
          }
        } @else if (!loadError()) {
          <p class="gh-faint">Looking for agents on this machine…</p>
        }
      </fieldset>
      @if (loadError()) { <p class="gh-err" role="alert">Couldn’t list the agents. {{ loadError() }}</p> }
      @if (agents() && !chosenAvailable()) { <p class="gh-faint">No agent here can review. Install Claude Code, Codex or OpenCode on this machine.</p> }
      <label class="label" for="agent-review-note">What to focus on <span class="gh-faint">(optional)</span></label>
      <textarea id="agent-review-note" class="gh-area" rows="3" placeholder="The migration, say, or error handling" [value]="note()" (input)="note.set(area($event))"></textarea>
      @if (error()) { <p class="gh-err" role="alert">{{ error() }}</p> }
      <button type="button" class="gh-btn primary go" [disabled]="busy() || !chosenAvailable()" (click)="start()">{{ busy() ? 'Starting…' : 'Start review' }}</button>
    </hares-gh-sheet>
  `,
})
export class AgentReviewSheet {
  private readonly api = inject(GithubApi);
  private readonly router = inject(Router);
  readonly open = input.required<boolean>();
  readonly repo = input.required<string>();
  readonly number = input.required<number>();
  readonly dismissed = output<void>();
  protected readonly agents = signal<ReviewAgent[] | null>(null);
  protected readonly chosen = signal<ReviewAgentId | null>(null);
  protected readonly note = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly loadError = signal<string | null>(null);
  /** One id per opening, so a double tap or a retry after a lost answer starts one review. */
  private clientId = '';

  constructor() {
    // The list is read each time the sheet opens: an agent installed since shows without a reload.
    effect(() => {
      if (this.open()) untracked(() => void this.load());
    });
  }

  protected chosenAvailable(): boolean {
    const id = this.chosen();
    return !!id && !!this.agents()?.some((agent) => agent.id === id && agent.available);
  }

  protected area(event: Event): string {
    return (event.target as HTMLTextAreaElement).value;
  }

  private async load(): Promise<void> {
    this.clientId = crypto.randomUUID();
    this.error.set(null);
    this.loadError.set(null);
    try {
      const agents = await this.api.reviewAgents();
      this.agents.set(agents);
      if (!agents.some((agent) => agent.id === this.chosen() && agent.available)) this.chosen.set(firstAvailable(agents));
    } catch (error) {
      this.loadError.set(error instanceof Error ? error.message : 'Try again.');
    }
  }

  protected async start(): Promise<void> {
    const agent = this.chosen();
    if (!agent || !this.chosenAvailable()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const note = this.note().trim();
      const id = await this.api.startAgentReview(this.repo(), this.number(), { agent, ...(note ? { note } : {}), clientId: this.clientId });
      this.note.set('');
      await this.router.navigate(['/s', id]);
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'The review didn’t start.');
    } finally {
      this.busy.set(false);
    }
  }
}
