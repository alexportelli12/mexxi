import { describe, expect, it } from 'vitest';
import { linesHint } from './composer';

describe('composer hint', () => {
  // Break caught: a pasted message's lines counted wrong, or the hint shown for a one-line message.
  it('counts the lines of a multi-line message and says the breaks are kept', () => {
    expect(linesHint('Two notes:\n\n1. Meta\n2. Bars\n\nThen verify')).toBe('6 lines. Pasted text keeps its line breaks.');
    expect(linesHint('one line')).toBe('');
    // A trailing break is no new line.
    expect(linesHint('one line\n')).toBe('');
  });
});
