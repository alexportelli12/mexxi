import { namesList } from './issue-logic';
import type { GithubFreshness } from './models';

/** "16:40" in the person's own clock. */
const clock = (iso: string): string => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

/**
 * The one line a GitHub screen shows about how current it is, or null when there is nothing to say. A refresh the
 * person asked for comes first, then the rate limit, then repos still loading, then an old answer.
 */
export function freshnessLine(freshness: GithubFreshness | null, refreshing: boolean): string | null {
  if (refreshing) return 'Refreshing from GitHub…';
  if (!freshness) return null;
  if (freshness.rateLimitedUntil) return `GitHub rate limit, refreshing at ${clock(freshness.rateLimitedUntil)}`;
  if (freshness.loading.length) return `Loading ${namesList(freshness.loading)} from GitHub…`;
  if (freshness.asOf) return `Showing GitHub as of ${clock(freshness.asOf)}`;
  return null;
}

/** A skeleton only while nothing has ever loaded: no answer yet, or an empty one with every repo still on its first read. */
export function showSkeleton(count: number | null, freshness: GithubFreshness | null): boolean {
  if (count === null) return true;
  return count === 0 && (freshness?.loading.length ?? 0) > 0;
}
