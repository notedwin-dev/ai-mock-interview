/**
 * Ranked, per-key arrival ordering for asynchronous requests (the streaming
 * ASR bridge). A request is assigned a global rank synchronously at entry,
 * before any token lookup or body read. The key (a stream id) is only known
 * after parsing, so a rank is first `open`ed with an unknown key and then
 * `reserve`d on its key. A slot may proceed once every earlier rank on that
 * same key has been released, so unrelated streams never block each other.
 *
 * `includeUnknown` additionally treats an earlier rank whose key is still
 * unknown as a blocker. That is used by DELETE so a POST that entered before
 * it but is still parsing cannot lose its audio when the end frame is sent.
 */
interface RankEntry {
  key: string | null;
  released: boolean;
}

export interface OrderSlot {
  previous: Promise<void>;
  /** Settle this slot's successor, but only after its prerequisites settled. */
  release: () => Promise<void>;
}

export function createStreamOrder() {
  const ranks = new Map<number, RankEntry>();
  const listeners = new Set<() => void>();
  let fallbackRank = 0;

  const notify = () => {
    // Copy: a check removes itself from `listeners` once it resolves.
    for (const check of [...listeners]) check();
  };

  return {
    /** Record a rank synchronously, before any await, with an unknown key. */
    open(rank: number) {
      if (!ranks.has(rank)) ranks.set(rank, { key: null, released: false });
    },
    /** Settle a rank that never reached a key (e.g. an invalid body). */
    abandon(rank: number) {
      const entry = ranks.get(rank);
      if (entry && !entry.released) {
        entry.released = true;
        ranks.delete(rank);
      }
      notify();
    },
    /**
     * Reserve `rank` on `key`. The slot may proceed once all earlier ranks on
     * the same key have been released. With `includeUnknown`, an earlier rank
     * that has not been keyed yet also blocks the slot.
     */
    reserve(key: string, rank = fallbackRank++, includeUnknown = false): OrderSlot {
      const entry = ranks.get(rank) ?? { key: null, released: false };
      entry.key = key;
      ranks.set(rank, entry);
      // Keying this rank can unblock or newly block existing waiters.
      notify();

      const previous = new Promise<void>((resolve) => {
        const check = () => {
          for (const [otherRank, other] of ranks) {
            if (!other.released && otherRank < rank &&
                (other.key === key || (includeUnknown && other.key === null))) {
              return;
            }
          }
          listeners.delete(check);
          resolve();
        };
        listeners.add(check);
        // Defer the first check so an earlier rank parsed in the same tick can
        // key itself before this slot decides it has no predecessors.
        Promise.resolve().then(check);
      });

      return {
        previous,
        async release() {
          await previous;
          if (!entry.released) {
            entry.released = true;
            ranks.delete(rank);
            notify();
          }
        },
      };
    },
  };
}
