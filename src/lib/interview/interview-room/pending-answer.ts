/**
 * The composed room used to POST one turn per provider final, and Gemini
 * finalises a segment at every pause. A single spoken answer with two pauses
 * therefore became two answers: the first committed, the interview advanced to
 * the next question, and the continuation was attached to the wrong question or
 * rejected. These helpers hold the provider segments of one microphone
 * generation until the server says the answer is complete.
 */

/** Identity the caller knows for a provider segment, used only to drop replays. */
export type PendingSegmentId = string | number;

export interface PendingAnswer {
  /** Microphone generation the buffered segments belong to. */
  generation: number;
  /** Segments joined in arrival order, still unsent. */
  text: string;
  /**
   * Identity of the last accepted segment, when the caller supplied one. It is
   * the only thing that can distinguish a transport replay from a candidate
   * who genuinely says the same words twice.
   */
  lastSegmentId?: PendingSegmentId;
}

export const EMPTY_PENDING_ANSWER: PendingAnswer = { generation: -1, text: "" };

function pendingText(
  generation: number,
  text: string,
  segmentId: PendingSegmentId | undefined,
): PendingAnswer {
  return segmentId === undefined
    ? { generation, text }
    : { generation, text, lastSegmentId: segmentId };
}

/**
 * Add one provider segment to the buffer. A segment from a newer microphone
 * generation replaces the buffer: the previous answer was already submitted when
 * its bridge drained, so its text must not leak into this one.
 *
 * Every accepted segment is kept in arrival order. Text alone cannot tell a
 * replay from real speech: two provider boundaries can both yield "Yes", and
 * dropping the second would lose an answer. A replay is suppressed only when
 * the caller passes the segment's identity and it matches the previous one.
 */
export function appendPendingSegment(
  pending: PendingAnswer,
  generation: number,
  text: string,
  segmentId?: PendingSegmentId,
): PendingAnswer {
  const segment = text.trim();
  if (!segment) return pending;
  if (pending.generation !== generation) return pendingText(generation, segment, segmentId);
  if (segmentId !== undefined && pending.lastSegmentId === segmentId) return pending;
  const merged = pending.text ? `${pending.text} ${segment}` : segment;
  return pendingText(generation, merged, segmentId);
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
