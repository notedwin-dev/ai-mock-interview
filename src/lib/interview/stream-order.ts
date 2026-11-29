/**
 * Per-key arrival ordering for asynchronous requests (the streaming ASR
 * bridge). A slot waits for its predecessor before it may proceed, and its
 * release waits for that same predecessor before unblocking the successor —
 * so a rejected request still cannot let a later one overtake an earlier
 * valid request. Chains are keyed, so unrelated streams never block each
 * other.
 */
export interface OrderSlot {
  previous: Promise<void>;
  /** Settle this slot's successor, but only after its predecessor settled. */
  release: () => Promise<void>;
}

export function createStreamOrder() {
  const tails = new Map<string, Promise<void>>();
  return {
    reserve(key: string): OrderSlot {
      const previous = tails.get(key) ?? Promise.resolve();
      let resolveTail!: () => void;
      const tail = new Promise<void>((resolve) => {
        resolveTail = resolve;
      });
      tails.set(key, tail);
      return {
        previous,
        async release() {
          await previous;
          resolveTail();
          if (tails.get(key) === tail) tails.delete(key);
        },
      };
    },
  };
}
