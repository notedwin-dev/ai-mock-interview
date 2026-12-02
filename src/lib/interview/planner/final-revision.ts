/**
 * Binds a decisive Decisions reply to the provider final it evaluated. The
 * server increments `revision` once per final and echoes it on both the plain
 * and decisive events. A decisive reply for an older utterance or one already
 * submitted must never commit again.
 */
export interface FinalRevisionTracker {
  /** A non-decisive final marks the utterance whose grace is now armed. */
  observe(revision: number): void;
  /** A decisive reply may commit only for the current, unsubmitted revision. */
  canCommit(revision: number): boolean;
  markSubmitted(revision: number): void;
  /** A new server stream restarts revisions at zero. */
  reset(): void;
}

export function createFinalRevisionTracker(): FinalRevisionTracker {
  let current = -1;
  let submitted: number | null = null;
  return {
    observe(revision) {
      current = revision;
    },
    canCommit(revision) {
      return revision === current && submitted !== revision;
    },
    markSubmitted(revision) {
      submitted = revision;
    },
    reset() {
      current = -1;
      submitted = null;
    },
  };
}
