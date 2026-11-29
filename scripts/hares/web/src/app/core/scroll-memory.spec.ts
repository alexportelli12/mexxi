import { describe, expect, it } from 'vitest';
import { scrollKey, scrollTarget } from './scroll-memory';

describe('scroll memory', () => {
  const saved = new Map([['/prs', 640], ['/issues', 220], ['/prs/eduline-ai-shop/231', 900]]);

  // Break caught: switching tabs from the bottom bar always lands at the top, losing your place in the list.
  it('returns each main tab to its own place, however it is reached', () => {
    expect(scrollTarget('/prs', 'imperative', saved)).toBe(640);
    expect(scrollTarget('/issues?q=x', 'imperative', saved)).toBe(220);
    expect(scrollTarget('/ci', 'imperative', saved)).toBe(0);
  });

  // Break caught: a pull request opened from far down the list opens part-way down too.
  it('opens a new screen at the top, and returns to its place only on back or forward', () => {
    expect(scrollTarget('/prs/eduline-ai-shop/231', 'imperative', saved)).toBe(0);
    expect(scrollTarget('/prs/eduline-ai-shop/231', 'popstate', saved)).toBe(900);
  });

  it('leaves a session to its own scroll, which opens at the latest message', () => {
    expect(scrollTarget('/s/abc', 'popstate', saved)).toBe('own');
    expect(scrollTarget('/s/abc/terminal', 'imperative', saved)).toBe(0);
  });

  it('keeps a tab under its path, whatever its query', () => {
    expect(scrollKey('/prs?view=all')).toBe('/prs');
    expect(scrollKey('/issues/my-repo/73')).toBe('/issues/my-repo/73');
  });
});
