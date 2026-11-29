import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Icon } from '../../ui/icon';
import { TopBar } from '../../ui/top-bar';
import { IssuesPanel } from './ui/issues-panel';

/** Open issues across the configured repos; each opens its own page, and New issue writes one. */
@Component({
  selector: 'hares-issues-page',
  imports: [Icon, IssuesPanel, RouterLink, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-top-bar title="Issues">
      <span actions class="flex items-center gap-2">
        <a routerLink="/issues/new" class="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-raised px-4 text-[15px] font-semibold text-text no-underline"><hares-icon name="plus" [size]="18" />New issue</a>
        <a routerLink="/start" aria-label="Start a session" class="inline-flex size-11 items-center justify-center rounded-full bg-amber text-on-amber no-underline"><hares-icon name="plus" [size]="22" /></a>
      </span>
    </hares-top-bar>
    <div class="gh-page"><hares-issues-panel mode="page" /></div>
  `,
})
export class IssuesPage {}
