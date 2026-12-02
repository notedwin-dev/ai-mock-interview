/**
 * Post-await guards for the composed interview room. Each function describes a
 * race that cannot be unit-tested through the hook directly: a request that
 * settled after the room advanced, unmounted or changed microphone generation.
 * Keeping the decisions pure makes every branch characterisable.
 */

/**
 * A one-shot transcript read (initial history or opening reply) may only
 * replace the room if it still belongs to the same mount and no turn applied
 * while its response body was being decoded. `appliedTurns` is compared with
 * the value captured before the request, so an initial load with no
 * intervening turn still applies.
 */
export function loadedTranscriptStillApplies(input: {
  active: boolean;
  ended: boolean;
  mounted: boolean;
  appliedTurns: number;
  loadGeneration: number;
}): boolean {
  return (
    input.active &&
    !input.ended &&
    input.mounted &&
    input.appliedTurns === input.loadGeneration
  );
}

/**
 * A live transcript may be posted only into a mounted, open room. A new
 * capture must still own the current microphone generation; an explicit retry
 * and the terminal transcript of a bridge that is draining after mic-off are
 * user/room-lifetime work and may outlive that generation. A closed room and a
 * closing server endCall still block every kind of post.
 */
export function canPostLiveTranscript(input: {
  mounted: boolean;
  ended: boolean;
  serverEnding: boolean;
  generation: number;
  currentGeneration: number;
  isRetry: boolean;
  isDraining: boolean;
}): boolean {
  if (!input.mounted || input.ended || input.serverEnding) return false;
  return (
    input.isRetry ||
    input.isDraining ||
    input.generation === input.currentGeneration
  );
}

/**
 * A mic-off drain keeps its EventSource open until the provider's last
 * transcript arrives, even if the candidate has already started a new mic
 * session. That terminal event is still accepted; ordinary events from a
 * superseded generation are not, and no event is accepted after the room
 * closes.
 */
export function canAcceptLiveBridgeEvent(input: {
  ended: boolean;
  generation: number;
  currentGeneration: number;
  draining: boolean;
}): boolean {
  return (
    !input.ended &&
    (input.draining || input.generation === input.currentGeneration)
  );
}

/**
 * A current-generation playback failure must release the "speaking" indicator;
 * a deliberate barge-in/teardown or a superseded reply must not touch the newer
 * reply's state. Mirrors the playback-token guard around the success path.
 */
export function shouldClearSpeakingAfterPlaybackFailure(input: {
  aborted: boolean;
  ended: boolean;
  mounted: boolean;
  playbackCurrent: boolean;
}): boolean {
  return (
    !input.aborted &&
    !input.ended &&
    input.mounted &&
    input.playbackCurrent
  );
}

/**
 * The typed answer form owns its own lock. Playback of the previous reply may
 * legitimately move the room indicator to "speaking" while the typed request
 * is still pending, but that must not unlock the form or allow a second
 * submission.
 */
export function typedAnswerForm(input: {
  thinking: boolean;
  typedPending: boolean;
  draft: string;
  serverEnding: boolean;
}): { locked: boolean; canSubmit: boolean; submitPending: boolean } {
  const locked = input.thinking || input.typedPending;
  return {
    locked,
    canSubmit:
      !locked && !input.serverEnding && input.draft.trim().length > 0,
    submitPending: locked,
  };
}
