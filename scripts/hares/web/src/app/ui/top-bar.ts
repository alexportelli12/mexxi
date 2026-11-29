import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { LiveService } from '../core/live';
import { clockTime } from '../core/session-view';
import type { Phase } from '../models';
import { brand } from '../words';
import { Icon } from './icon';
import { Lantern } from './lantern';

/**
 * The compact header every phone screen shares: one 56 pixel row with the way back, the title and the screen's
 * actions, sticky while the page scrolls. Under it, a thin strip says when atlas can't be reached; it never covers
 * what the screen shows. Projected content: [actions] on the right, [below] under the row (a session's run track).
 * On a desktop the app's own header does this job, so the bar is hidden there unless `desktop` is set.
 */
@Component({
  selector: 'hares-top-bar',
  imports: [Icon, Lantern, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'sticky top-0 z-30 block border-b border-line bg-bg pt-[env(safe-area-inset-top)]', '[class.lg:hidden]': '!desktop()' },
  template: `
    <div class="flex h-14 items-center gap-1 pr-2.5" [class.pl-1]="!!back()" [class.pl-3.5]="!back()">
      @if (back(); as to) {
        <a [routerLink]="to" class="inline-flex size-11 flex-none items-center justify-center rounded-full text-text no-underline" [attr.aria-label]="backLabel()"><hares-icon name="back" [size]="22" /></a>
      }
      @if (brandMode()) {
        <span class="flex min-w-0 flex-1 items-center gap-3.5">
          <span class="inline-flex min-h-10 items-center gap-2.5">
            <hares-lantern [phase]="live.counts().waiting ? 'waiting' : live.counts().working ? 'working' : 'idle'" />
            <span class="text-xl font-bold tracking-[-0.025em]">{{ brand }}</span>
          </span>
          <span class="inline-flex items-center gap-1.5 text-[13px] font-medium" [class]="live.offline() ? 'text-red' : 'text-teal'">
            <span aria-hidden="true" class="size-1.5 rounded-full" [class]="live.offline() ? 'bg-red' : 'bg-teal'"></span>{{ host() }} {{ live.offline() ? 'offline' : 'live' }}
          </span>
        </span>
      } @else {
        <span class="flex min-w-0 flex-1 flex-col justify-center" [class.pl-1]="!!back()">
          @if (heading()) {
            <h1 class="truncate text-[17px] leading-[1.25] font-semibold tracking-[-0.012em]">{{ title() }}</h1>
          } @else {
            <span class="truncate text-[17px] leading-[1.25] font-semibold tracking-[-0.012em]">{{ title() }}</span>
          }
          @if (subtitle()) {
            <span class="flex min-w-0 items-center gap-1.5 text-[13px] leading-[1.3] text-faint">
              @if (phase(); as dot) { <hares-lantern size="sm" [phase]="dot" /> }<span class="truncate">{{ subtitle() }}</span>
            </span>
          }
        </span>
      }
      <span class="flex flex-none items-center gap-1"><ng-content select="[actions]" /></span>
    </div>
    <ng-content select="[below]" />
    @if (strip()) {
      <div role="status" class="flex h-7 items-center gap-2 bg-red-soft px-5 text-[13px] font-medium text-text">
        <span aria-hidden="true" class="size-1.5 flex-none rounded-full bg-red"></span><span class="truncate">{{ strip() }}</span>
      </div>
    }
  `,
})
export class TopBar {
  protected readonly live = inject(LiveService);
  protected readonly brand = brand;
  readonly title = input('');
  readonly subtitle = input('');
  /** A lantern before the subtitle: a session's state. */
  readonly phase = input<Phase | null>(null);
  /** False when the screen has its own visible h1 (a pull request's title): the bar's title is then plain text. */
  readonly heading = input(true);
  /** Where back goes; none on the four main tabs. */
  readonly back = input<string | readonly (string | number)[] | null>(null);
  readonly backLabel = input('Back');
  /** Now's header: the lantern, the name and whether atlas is live, in place of a title. */
  readonly brandMode = input(false, { alias: 'brand' });
  readonly desktop = input(false);
  protected host = () => this.live.health()?.host ?? 'atlas';
  /** "Reconnecting to atlas. What you see is from 23:48." while the stream is down or herdr can't be seen. */
  protected readonly strip = computed(() => {
    if (!this.live.offline() && this.live.connection() !== 'reconnecting') return '';
    const at = this.live.lastSeenLabel();
    return `Reconnecting to ${this.host()}.${at ? ` What you see is from ${clockTime(at)}.` : ''}`;
  });
}
