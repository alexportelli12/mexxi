import { reviewCommand } from '../../words';
import { agentReviewed, firstAvailable } from './agent-review-logic';
import type { ReviewAgent } from './models';

const comment = (bodyHtml: string) => ({ id: 1, author: 'alex', createdAt: '2026-06-10T10:00:00Z', bodyHtml });
const thread = (bodyHtml: string) => ({ id: 2, path: 'src/a.ts', line: 3, resolved: false, comments: [comment(bodyHtml)] });

describe('agentReviewed', () => {
  // Break caught: Address review never shows after an agent's review, or shows for any comment at all.
  const capitalised = reviewCommand.charAt(0).toUpperCase() + reviewCommand.slice(1);
  it('sees a review signed by the review command in a general comment or on a line, and nothing else', () => {
    expect(agentReviewed({ comments: [comment(`<p>Looks fine.</p><p>— <em>${reviewCommand}</em>, Codex</p>`)], threads: [] })).toBe(true);
    expect(agentReviewed({ comments: [], threads: [thread(`<p>Off by one here.</p><p><sub>${capitalised} (Claude Code)</sub></p>`)] })).toBe(true);
    expect(agentReviewed({ comments: [comment('<p>Please review this.</p>')], threads: [thread('<p>Nit.</p>')] })).toBe(false);
    expect(agentReviewed({ comments: [comment(`<a href="https://x/${reviewCommand}">x</a> ${reviewCommand}ified`)], threads: [] })).toBe(false);
  });
});

describe('firstAvailable', () => {
  const agent = (id: ReviewAgent['id'], available: boolean): ReviewAgent => ({ id, name: id, installed: available, available, reason: available ? null : 'Not installed on this machine.' });
  // Break caught: the sheet preselects an agent that can't review, so Start review sends one the server refuses.
  it('picks the first agent that can review, or none', () => {
    expect(firstAvailable([agent('claude', false), agent('codex', true), agent('opencode', true)])).toBe('codex');
    expect(firstAvailable([agent('claude', false), agent('agy', false)])).toBeNull();
  });
});
