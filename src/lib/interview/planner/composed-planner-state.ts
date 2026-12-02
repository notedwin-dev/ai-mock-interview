/**
 * Pure state decisions for the composed planner adapter. The hook owns the
 * media and network side effects; keeping the race-sensitive decisions here
 * makes them unit-testable without React or a DOM.
 */

export interface BatchWindowStop {
  /** Teardown (mic-off/unmount) stopped the recorder mid-window. */
  stopped: boolean;
  /** The recorder emitted audio for the window that just stopped. */
  hasAudio: boolean;
}

/**
 * Only a window that ended on its own four-second schedule is a completed
 * answer. Muting stops the recorder too; its remaining partial audio must not
 * be transcribed and submitted as a shortened planner turn.
 */
export function shouldSubmitBatchWindow({ stopped, hasAudio }: BatchWindowStop): boolean {
  return !stopped && hasAudio;
}

export interface FailedAnswerKept {
  typedDraft: string;
  /** The failed answer when the draft field already holds newer text. */
  retryText: string | null;
}

/**
 * A failed spoken answer goes back into the typed field when it is empty. If
 * the candidate already started typing a newer answer, keep that draft
 * untouched and retain the failed answer for a separate retry action instead
 * of silently dropping it.
 */
export function keepFailedAnswer({
  failedText,
  typedDraft,
}: {
  failedText: string;
  typedDraft: string;
}): FailedAnswerKept {
  const failed = failedText.trim();
  if (!failed) return { typedDraft, retryText: null };
  if (typedDraft === "") return { typedDraft: failed, retryText: null };
  return { typedDraft, retryText: failed };
}
