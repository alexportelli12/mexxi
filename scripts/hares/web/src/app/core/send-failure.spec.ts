import { describe, expect, it } from 'vitest';
import { ApiError } from './api';
import { sendFailure } from './send-failure';

describe('send failure', () => {
  // Break caught: herdr refusing a message shown as a lost connection, or the reason herdr gave dropped.
  it('says herdr refused, with its reason, and that the text is kept', () => {
    expect(sendFailure(new ApiError(502, "herdr didn't accept the message: Invalid text."))).toEqual({
      lead: 'herdr didn’t accept that message.', rest: 'Your text is kept. It said: Invalid text. Try again, or send it through the terminal.',
    });
  });

  it('passes on a length refusal in the server’s words, and keeps the text', () => {
    expect(sendFailure(new ApiError(400, 'The text is 25,000 characters. Shorten it, or send it in parts.')).rest)
      .toBe('The text is 25,000 characters. Shorten it, or send it in parts. Your text is kept.');
  });

  it('keeps the stale refusal’s fixed wording', () => {
    expect(sendFailure(new ApiError(409, 'moved', 'stale')).lead).toBe('The session changed since you looked; check it again.');
  });
});
