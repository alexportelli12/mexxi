import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { freshnessLine } from '../freshness-logic';
import { GithubApi } from '../github-api';

/**
 * One quiet line above a GitHub list saying how current it is (still loading, an old answer, the rate limit), and a
 * Refresh button that reads every repo from GitHub now. On a phone, pulling the page down does the same (PullRefresh).
 */
@Component({
  selector: 'hares-gh-freshness',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="gh-fresh">
      <p class="gh-faint" role="status">{{ line() }}</p>
      <!-- aria-disabled, not disabled: a disabled button drops keyboard focus to the page. A press while refreshing is ignored. -->
      <button type="button" class="gh-btn ghost" [attr.aria-disabled]="api.refreshing() ? 'true' : null" (click)="refresh()">Refresh</button>
    </div>
    @if (api.refreshError(); as error) { <p class="gh-err" role="alert">Couldn’t refresh. {{ error }}</p> }
  `,
})
export class GhFreshness {
  protected readonly api = inject(GithubApi);
  protected readonly line = computed(() => freshnessLine(this.api.freshness(), this.api.refreshing()) ?? '');

  protected refresh(): void {
    void this.api.refresh();
  }
}
