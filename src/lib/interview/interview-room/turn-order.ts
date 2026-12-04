/**
 * Ordered turn-result queue shared by typed, batch and live answers. Capture
 * sequences are 1-based, so the first issued sequence is also the first slot
 * to consume — starting the consumer at 0 would strand every result. A result
 * that settles before an earlier capture waits in the queue instead of
 * overwriting it.
 */

/** A settled turn: a null generation means room-lifetime state, which survives
 *  a mic restart; a number scopes the result to one recording generation. */
export type TurnResult<T> = { generation: number | null; body: T | null };

/** A capture rejected before its POST: only its own mic session may apply it. */
export function capturedTurnResult<T>(generation: number, body: T | null): TurnResult<T> {
  return { generation, body };
}

/** A response that was already submitted (or an explicit retry). Its generation
 *  is cleared so a mic restart cannot discard a successful reply — including
 *  an endCall — after the server has accepted it. */
export function submittedTurnResult<T>(body: T | null): TurnResult<T> {
  return { generation: null, body };
}

export function createTurnOrderQueue<T>(apply: (value: T | null) => void) {
  let lastIssued = 0;
  let nextToConsume = 1;
  const pending = new Map<number, T | null>();
  return {
    /** Reserves the next capture-order slot (1, 2, 3, …). */
    issue(): number {
      lastIssued += 1;
      return lastIssued;
    },
    /** Stores a settled slot and consumes every consecutive settled slot. */
    settle(sequence: number, value: T | null): void {
      pending.set(sequence, value);
      while (pending.has(nextToConsume)) {
        const next = pending.get(nextToConsume) ?? null;
        pending.delete(nextToConsume);
        nextToConsume += 1;
        apply(next);
      }
    },
  };
}
