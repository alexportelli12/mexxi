import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { now } from '../core/clock';
import { phaseOf, shortAge } from '../core/session-view';
import type { Session } from '../models';
import { Icon } from './icon';
import { Lantern } from './lantern';
import { RunTrackView } from './run-track';
import { SessionActions } from './session-actions';

/**
 * One session in a list: the lantern, the title with its age, what it is doing, and its repo. A session running the
 * workflow also shows its run's six steps; that track opens the run's details, so it sits beside the link. The
 * dots open the session's actions: End for a live one, Remove from list and Resume for a finished one.
 */
@Component({
  selector: 'hares-session-row',
  imports: [Icon, Lantern, RouterLink, RunTrackView, SessionActions],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block border-b border-line', '[class.opacity-50]': 'dim()' },
  template: `
    <div class="flex items-start">
    <a [routerLink]="['/s', session().id]" class="flex min-w-0 flex-1 items-start gap-3.5 pt-4 text-text no-underline" [class.pb-4]="!session().run" [class.pb-2]="!!session().run">
      <hares-lantern class="mt-1.5" [phase]="phase()" />
      <span class="flex min-w-0 flex-1 flex-col gap-1">
        <span class="flex items-baseline justify-between gap-3">
          <span class="text-base leading-[1.3] font-medium">{{ session().title }}</span>
          <span class="tnum flex-none text-[13.5px] text-faint">{{ age() }}</span>
        </span>
        <span class="text-[14.5px] leading-[1.35]" [class]="phase() === 'waiting' ? 'text-amber-text' : phase() === 'working' ? 'text-muted' : 'text-faint'">{{ session().line }}</span>
        <span class="text-[13.5px] leading-[1.3] text-faint">{{ session().repo || 'No repo' }}</span>
      </span>
    </a>
    <button type="button" class="-mr-3 mt-2 inline-flex size-11 flex-none cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-muted" [attr.aria-label]="'Actions for ' + session().title" aria-haspopup="dialog" (click)="actions.set(true)"><hares-icon name="dots" [size]="18" /></button>
    </div>
    @if (session().run; as run) { <hares-run-track class="pb-3 pl-6" [track]="run" /> }
    <hares-session-actions [session]="session()" [open]="actions()" focusAfter="h-atlas" (closed)="actions.set(false)" />
  `,
})
export class SessionRow {
  readonly session = input.required<Session>();
  /** Shown at half strength while atlas can't be seen: what is listed may be out of date. */
  readonly dim = input(false);
  protected readonly phase = computed(() => (this.session().alive ? phaseOf(this.session().status) : 'idle'));
  protected readonly age = computed(() => shortAge(this.session().lastActivityAt, now()));
  protected readonly actions = signal(false);
}
