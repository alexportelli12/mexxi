import { reviewCommand } from '../../words';
import { agentReviewed, firstAvailable } from './agent-review-logic';
import type { ReviewAgent } from './models';

const comment = (bodyHtml: string) => ({ id: 1, author: 'alex', createdAt: '2026-06-10T10:00:00Z', bodyHtml });
const thread = (bodyHtml: string) => ({ id: 2, path: 'src/a.ts', line: 3, resolved: false, comments: [comment(bodyHtml)] });

describe('agentReviewed', () => {
  // Break caught: Address review never shows after an agent's review, or shows for any comment that names the command.
  it('sees the signature the review command ends its review with, from any host, and nothing else', () => {
    expect(agentReviewed({ comments: [comment(`<p>2 findings.</p><p>— reviewed by Claude Code via /${reviewCommand}</p>`)], threads: [] })).toBe(true);
    expect(agentReviewed({ comments: [], threads: [thread(`<p>Off by one.</p><p>— reviewed by Codex via $mexxi-${reviewCommand}</p>`)] })).toBe(true);
    expect(agentReviewed({ comments: [comment('<p>Please review this.</p>')], threads: [thread('<p>Nit.</p>')] })).toBe(false);
    expect(agentReviewed({ comments: [comment(`<p>Could you run /${reviewCommand} on this?</p>`)], threads: [] })).toBe(false);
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
