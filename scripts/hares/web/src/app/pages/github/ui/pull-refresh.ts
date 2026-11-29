import { Directive, inject } from '@angular/core';
import { GithubApi } from '../github-api';

/** How far a finger must pull down from the top of the page to refresh. */
export const PULL_PX = 72;

/**
 * Pull to refresh on a GitHub screen: a single finger dragged down at least PULL_PX while the page is scrolled to the
 * top reads every repo from GitHub now. It never prevents scrolling; the freshness line says it is refreshing.
 */
@Directive({
  selector: '[haresPullRefresh]',
  host: { '(touchstart)': 'start($event)', '(touchmove)': 'move($event)', '(touchend)': 'end()', '(touchcancel)': 'cancel()' },
})
export class PullRefresh {
  private readonly api = inject(GithubApi);
  private from: number | null = null;
  private pulled = 0;

  protected start(event: TouchEvent): void {
    this.pulled = 0;
    this.from = event.touches.length === 1 && window.scrollY <= 0 ? event.touches[0].clientY : null;
  }

  protected move(event: TouchEvent): void {
    if (this.from !== null && event.touches.length === 1) this.pulled = event.touches[0].clientY - this.from;
    else this.from = null;
  }

  protected end(): void {
    if (this.from !== null && this.pulled >= PULL_PX) void this.api.refresh();
    this.cancel();
  }

  protected cancel(): void {
    this.from = null;
    this.pulled = 0;
  }
}
