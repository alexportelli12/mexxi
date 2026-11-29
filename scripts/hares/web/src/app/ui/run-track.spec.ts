import { describe, expect, it } from 'vitest';
import type { RunTrack } from '../models';
import { runLine } from './run-track';

const track = (states: string[], pr: RunTrack['pr'] = null): RunTrack => ({
  steps: (['prepared', 'started', 'built', 'checked', 'published', 'ci'] as const).map((key, index) => ({ key, label: ['Prepared', 'Started green', 'Built', 'Checked', 'Published', 'CI green'][index], state: states[index] as never, at: null, detail: null })),
  current: '', branch: null, worktree: null, port: null, lastVerify: null, evidenceCommit: null, pr, ci: null,
});

describe('run line', () => {
  // Break caught: the caption counts steps from zero or names the wrong step, so "step 4 of 6" says something else.
  it('names the step in progress and its place in six', () => {
    expect(runLine(track(['done', 'done', 'done', 'current', 'pending', 'pending']))).toBe('checked, step 4 of 6');
  });

  it('says which step failed, and that a finished run is green', () => {
    expect(runLine(track(['done', 'failed', 'pending', 'pending', 'pending', 'pending']))).toBe('started green failed');
    expect(runLine(track(['done', 'done', 'done', 'done', 'done', 'done'], { url: 'u', number: 7 }))).toBe('done, PR #7 is green');
  });
});
