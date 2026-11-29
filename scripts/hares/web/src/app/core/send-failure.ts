import { ApiError, STALE_MESSAGE, isStale } from './api';

export interface SendFailure {
  /** The first sentence, set in bold. */
  lead: string;
  rest: string;
}

/** The server's words when herdr refuses (guard.mjs), with its reason after them. */
const HERDR = /^herdr didn.t accept the message: /;

/**
 * What to say when a message to a session wasn't sent. Always an error with the text kept, never the
 * lost-connection look: that belongs to the header's strip, and only when atlas can't be reached.
 */
export function sendFailure(error: unknown): SendFailure {
  if (isStale(error)) return { lead: `${STALE_MESSAGE}.`, rest: 'Your text is kept.' };
  if (error instanceof ApiError && error.status === 0) return { lead: 'Can’t reach the server.', rest: 'Your text is kept. Send it again once it’s back.' };
  if (error instanceof ApiError && error.status === 400) return { lead: 'The message wasn’t sent.', rest: `${error.message} Your text is kept.` };
  const reason = error instanceof Error && HERDR.test(error.message) ? ` It said: ${error.message.replace(HERDR, '').replace(/\.?$/, '.')}` : '';
  return { lead: 'herdr didn’t accept that message.', rest: `Your text is kept.${reason} Try again, or send it through the terminal.` };
}
