import { reviewCommand } from '../../words';
import type { PrDetail, ReviewAgent, ReviewAgentId } from './models';

/** An agent's review ends with its signature, "reviewed by <agent> via /<review command>" (Codex: $mexxi-<review command>); a mere mention isn't one. */
const SIGNED = new RegExp(`reviewed by [^\\n<]{1,40} via [/$](?:mexxi-)?${reviewCommand}\\b`, 'i');

/**
 * Whether an agent has reviewed the pull request: a comment on it, general or on a line, signed by the review command.
 * The agent posts with the person's own GitHub login, so the signature is what tells its review apart.
 */
export function agentReviewed(pr: Pick<PrDetail, 'threads' | 'comments'>): boolean {
  const bodies = [...pr.comments, ...pr.threads.flatMap((thread) => thread.comments)].map((comment) => comment.bodyHtml);
  return bodies.some((html) => SIGNED.test(html.replace(/<[^>]*>/g, ' ')));
}

/** The agent picked when the sheet opens: the first that can review, or none. */
export function firstAvailable(agents: readonly ReviewAgent[]): ReviewAgentId | null {
  return agents.find((agent) => agent.available)?.id ?? null;
}
