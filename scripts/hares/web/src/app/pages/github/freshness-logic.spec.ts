import { freshnessLine, showSkeleton } from './freshness-logic';

const fresh = { loading: [], asOf: null, rateLimitedUntil: null };
const at = (hours: number, minutes: number) => new Date(2026, 10, 29, hours, minutes).toISOString();

describe('freshnessLine', () => {
  it('says nothing about a current answer', () => {
    expect(freshnessLine(fresh, false)).toBeNull();
    expect(freshnessLine(null, false)).toBeNull();
  });

  it('names the repos still on their first read', () => {
    expect(freshnessLine({ ...fresh, loading: ['vot.mt', 'atlas-ops'] }, false)).toBe('Loading vot.mt and atlas-ops from GitHub…');
  });

  // Break caught: a rate-limited board failing or going quiet instead of saying when it reads again.
  it('says when the rate limit lets ħares read again, before anything else it could say', () => {
    expect(freshnessLine({ loading: ['vot.mt'], asOf: at(16, 2), rateLimitedUntil: at(16, 40) }, false)).toBe('GitHub rate limit, refreshing at 16:40');
  });

  it('gives an old answer the time it was current', () => {
    expect(freshnessLine({ ...fresh, asOf: at(9, 5) }, false)).toBe('Showing GitHub as of 09:05');
  });

  it('says it is refreshing while a refresh the person asked for runs', () => {
    expect(freshnessLine({ ...fresh, rateLimitedUntil: at(16, 40) }, true)).toBe('Refreshing from GitHub…');
  });
});

describe('showSkeleton', () => {
  // Break caught: a skeleton over a list that has loaded, or "nothing here" while every repo is still loading.
  it('shows one only while nothing has loaded', () => {
    expect(showSkeleton(null, null)).toBe(true);
    expect(showSkeleton(0, { ...fresh, loading: ['vot.mt'] })).toBe(true);
    expect(showSkeleton(0, fresh)).toBe(false);
    expect(showSkeleton(3, { ...fresh, loading: ['vot.mt'] })).toBe(false);
  });
});
