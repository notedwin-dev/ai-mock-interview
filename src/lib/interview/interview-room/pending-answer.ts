/**
 * The composed room used to POST one turn per provider final, and Gemini
 * finalises a segment at every pause. A single spoken answer with two pauses
 * therefore became two answers: the first committed, the interview advanced to
 * the next question, and the continuation was attached to the wrong question or
 * rejected. These helpers hold the provider segments of one microphone
 * generation until the server says the answer is complete.
 */

export interface PendingAnswer {
  /** Microphone generation the buffered segments belong to. */
  generation: number;
  /** Segments joined in arrival order, still unsent. */
  text: string;
}

export const EMPTY_PENDING_ANSWER: PendingAnswer = { generation: -1, text: "" };

/**
 * Add one provider segment to the buffer. A segment from a newer microphone
 * generation replaces the buffer: the previous answer was already submitted when
 * its bridge drained, so its text must not leak into this one.
 */
export function appendPendingSegment(
  pending: PendingAnswer,
  generation: number,
  text: string,
): PendingAnswer {
  const segment = text.trim();
  if (!segment) return pending;
  if (pending.generation !== generation) return { generation, text: segment };
  if (!pending.text) return { generation, text: segment };
  if (pending.text === segment) return pending;
  return { generation, text: `${pending.text} ${segment}` };
}

/**
 * Take the buffered answer for a generation. Returns the empty state and an
 * empty string when nothing is buffered, or when only a stale generation is
 * buffered (its bridge drained and submitted it already).
 */
export function takePendingAnswer(
  pending: PendingAnswer,
  generation: number,
): { pending: PendingAnswer; text: string } {
  if (pending.generation !== generation) return { pending, text: "" };
  return { pending: EMPTY_PENDING_ANSWER, text: pending.text };
}
