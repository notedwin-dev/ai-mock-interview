/**
 * Ranked, per-key arrival ordering for asynchronous requests (the streaming
 * ASR bridge). A request is assigned a global rank synchronously at entry,
 * before any token lookup or body read. When the stream id is available from
 * transport metadata (the `?streamId=` relay URL), the rank is keyed at
 * `open` time, so even a stalled body read cannot let a later request on the
 * same stream overtake it. Ranks whose key is only known after parsing start
 * unknown and are keyed by `reserve`. A slot may proceed once every earlier
 * rank on that same key has been released, so unrelated streams never block
 * each other.
 *
 * `includeUnknown` additionally treats an earlier rank whose key is still
 * unknown as a blocker. That is used by DELETE so a legacy POST that entered
 * before it but is still parsing cannot lose its audio when the end frame is
 * sent. A rank also carries its owning generation (known at `open` from the
 * request path), so an unknown rank only blocks waiters in that generation:
 * one stalled body upload cannot strand DELETEs for unrelated generations.
 * New clients key their POSTs at entry, so an unknown rank no longer holds up
 * finalization of an unrelated stream.
 */
interface RankEntry {
  key: string | null;
  /** Owning generation, known at `open` even when the key is only in the body. */
  scope: string | null;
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
    /**
     * Record a rank synchronously, before any await. Pass `key` when it is
     * already known from transport metadata so same-stream ordering does not
     * depend on when (or whether) a body read completes.
     */
    open(rank: number, key: string | null = null, scope: string | null = null) {
      const existing = ranks.get(rank);
      if (!existing) ranks.set(rank, { key, scope, released: false });
      else {
        if (key !== null && existing.key === null) existing.key = key;
        if (scope !== null && existing.scope === null) existing.scope = scope;
      }
      if (key !== null) notify();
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
    reserve(
      key: string,
      rank = fallbackRank++,
      includeUnknown = false,
      scope: string | null = null,
    ): OrderSlot {
      const entry = ranks.get(rank) ?? { key: null, scope: null, released: false };
      entry.key = key;
      if (scope !== null) entry.scope = scope;
      ranks.set(rank, entry);
      // Keying this rank can unblock or newly block existing waiters.
      notify();

      const previous = new Promise<void>((resolve) => {
        const check = () => {
          for (const [otherRank, other] of ranks) {
            if (!other.released && otherRank < rank &&
                (other.key === key || (
                  includeUnknown &&
                  other.key === null &&
                  // An unkeyed (body-only) upload may only hold up a waiter in
                  // the SAME generation. With no scope supplied, keep the
                  // legacy process-wide behaviour.
                  (scope === null || other.scope === scope)
                ))) {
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
