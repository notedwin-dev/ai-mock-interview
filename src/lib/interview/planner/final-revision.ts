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
  /**
   * Any other commit path (the quiet timer) consumes the currently observed
   * revision, so a late decisive reply for it cannot submit a newer draft.
   */
  markCurrentSubmitted(): void;
  /** A new server stream restarts revisions at zero. */
  reset(): void;
}

/**
 * A decisive reply may commit only the provider-final draft for its exact
 * revision. A genuine interim clears `draftFinal` without changing the
 * revision, so its newer words must not be submitted by a late decision for
 * the previous utterance.
 */
export function canCommitDecisiveDraft(
  tracker: FinalRevisionTracker,
  revision: number,
  draftFinal: boolean,
): boolean {
  return draftFinal && tracker.canCommit(revision);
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
    markCurrentSubmitted() {
      if (current >= 0) submitted = current;
    },
    reset() {
      current = -1;
      submitted = null;
    },
  };
}
