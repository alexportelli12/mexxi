import { ChangeDetectionStrategy, Component, inject, input, output, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiService, failureMessage } from '../core/api';
import { LiveService } from '../core/live';
import { expectOf, isFinished } from '../core/session-view';
import type { Session } from '../models';
import { Banner } from './banner';
import { ConfirmPanel } from './confirm-panel';
import { Icon } from './icon';
import { Sheet } from './sheet';

/**
 * A session's actions from a list row. A finished session can be resumed (unless it never started), opened at its
 * pull request or removed from the list; removing hides it here and closes the shell its pane left open. A live one opens, and End closes its pane after a confirmation.
 */
@Component({
  selector: 'hares-session-actions',
  imports: [Banner, ConfirmPanel, Icon, RouterLink, Sheet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-sheet [open]="open()" [heading]="session().title || 'Session'" (closed)="close()">
      @if (failure(); as message) { <hares-banner class="mx-3 mb-2" kind="error">{{ message }}</hares-banner> }
      @if (finished()) {
        @if (session().endedBy !== 'failed') {
          <button type="button" class="menu-item" [disabled]="busy()" (click)="resume()"><span class="text-teal"><hares-icon name="resume" /></span>Resume</button>
        }
      } @else {
        <a class="menu-item no-underline" [routerLink]="['/s', session().id]" (click)="close()"><span class="text-muted"><hares-icon name="chevron" /></span>Open session</a>
      }
      @if (session().links.pr; as pr) {
        <a class="menu-item no-underline" [routerLink]="['/prs', pr.repo, pr.number]" (click)="close()"><span class="text-muted"><hares-icon name="pr" /></span>Open PR #{{ pr.number }}</a>
      }
      <div class="mx-3 my-2 h-px bg-line"></div>
      @if (finished()) {
        <button type="button" class="menu-item" [disabled]="busy()" (click)="remove()"><span class="text-muted"><hares-icon name="x" /></span>Remove from list</button>
        <p class="mx-3 mt-1 text-[13.5px] leading-[1.4] text-faint">Hides it here, and closes the shell tab its pane left open, if any. The transcript and activity stay, and it still opens from its pull request, issue or Activity.</p>
      } @else {
        <button type="button" class="menu-item text-red" [attr.aria-expanded]="ending()" (click)="ending.set(!ending())"><hares-icon name="x" />End session</button>
        @if (ending()) {
          <hares-confirm-panel class="mx-3 mt-1" label="Confirm ending the session" cancelLabel="Keep it" confirmLabel="End session" [busy]="busy()" (cancelled)="ending.set(false)" (confirmed)="end()">Closes its herdr pane. The transcript stays, and you can resume it later.</hares-confirm-panel>
        }
      }
    </hares-sheet>
  `,
})
export class SessionActions {
  private readonly api = inject(ApiService);
  private readonly live = inject(LiveService);
  private readonly router = inject(Router);
  readonly session = input.required<Session>();
  readonly open = input.required<boolean>();
  /** The id of what takes focus once Remove or End has taken this row (and its button) away; null keeps the dialog's own return. */
  readonly focusAfter = input<string | null>(null);
  readonly closed = output<void>();
  protected readonly busy = signal(false);
  protected readonly ending = signal(false);
  protected readonly failure = signal<string | null>(null);
  protected readonly finished = (): boolean => isFinished(this.session());

  protected close(): void {
    this.ending.set(false);
    this.failure.set(null);
    this.closed.emit();
  }

  private async act(work: () => Promise<void>): Promise<void> {
    this.busy.set(true);
    this.failure.set(null);
    try {
      await work();
      this.close();
      void this.live.refresh(false);
    } catch (error) {
      this.failure.set(failureMessage(error));
    } finally {
      this.busy.set(false);
    }
  }

  protected resume(): Promise<void> {
    return this.act(async () => {
      const { session } = await this.api.resume(this.session().id);
      void this.router.navigate(['/s', session.id]);
    });
  }

  protected remove(): Promise<void> {
    return this.act(async () => { await this.api.remove(this.session().id); }).then(() => this.refocus());
  }

  protected end(): Promise<void> {
    return this.act(async () => { await this.api.end(this.session().id, expectOf(this.session())); }).then(() => this.refocus());
  }

  /** The button that opened the sheet leaves with its row, so focus goes somewhere that stays. */
  private refocus(): void {
    const id = this.focusAfter();
    if (id && !this.failure()) setTimeout(() => document.getElementById(id)?.focus());
  }
}
