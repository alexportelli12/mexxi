import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Icon } from '../../ui/icon';
import { StartButton } from '../../ui/start-button';
import { TopBar } from '../../ui/top-bar';
import { GhFreshness } from './ui/gh-freshness';
import { IssuesPanel } from './ui/issues-panel';
import { PullRefresh } from './ui/pull-refresh';

/** Open issues across the configured repos; each opens its own page, and New issue writes one. */
@Component({
  selector: 'hares-issues-page',
  imports: [GhFreshness, Icon, IssuesPanel, PullRefresh, RouterLink, StartButton, TopBar],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <hares-top-bar title="Issues">
      <span actions class="flex items-center gap-2">
        <a routerLink="/issues/new" class="inline-flex min-h-11 items-center gap-1.5 rounded-full bg-raised px-4 text-[15px] font-semibold text-text no-underline"><hares-icon name="plus" [size]="18" />New issue</a>
        <hares-start-button />
      </span>
    </hares-top-bar>
    <div class="gh-page" haresPullRefresh><hares-gh-freshness /><hares-issues-panel mode="page" /></div>
  `,
})
export class IssuesPage {}
