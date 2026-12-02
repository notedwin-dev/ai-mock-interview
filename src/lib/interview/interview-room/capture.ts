/**
 * Capture lifecycle helpers for the composed interview room. They are free of
 * React state so the post-await guards can be characterised without a DOM.
 */

export {
  recorderWindowMime,
  startPcmRelay,
  toBase64,
} from "@/lib/interview/audio-capture";

/** Bounds a teardown wait so mic-off cannot hang on a stalled request. */
export function withDeadline<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!work) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

export type Settlement = "settled" | "timed-out";

/**
 * Wait for a reply to finish, reporting whether the deadline won. Unlike
 * `withDeadline`, the caller needs to distinguish a completed reply from one
 * that must be cancelled, and a failed reply still counts as settled.
 */
export function waitForSettlement(
  work: Promise<unknown> | null | undefined,
  ms: number,
): Promise<Settlement> {
  if (!work) return Promise.resolve("settled");
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve("timed-out");
    }, ms);
    const settle = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve("settled");
    };
    work.then(settle, settle);
  });
}

/** Handshake outcome. A deliberate mic-off cancellation is NOT a failure. */
export type BridgeOpenResult = "opened" | "cancelled" | "failed";

/**
 * Post-await guard for a just-acquired microphone stream. A Mute click while
 * permission was pending, or a bridge handshake cancelled by mic-off, both
 * mean the acquired stream must be released and startup abandoned — before a
 * PCM relay (which no later teardown could stop) or a batch recorder starts.
 * A failed bridge is handled separately so its failure notice is preserved;
 * a Mute click on an already-open bridge is still finalized after draining.
 */
export function abandonAcquiredStream(input: {
  /** Live mute intent; omit when only the bridge outcome is being checked. */
  muted?: boolean;
  /** Null before the handshake; the bridge result once it settles. */
  bridge: BridgeOpenResult | null;
}): boolean {
  return input.muted === true || input.bridge === "cancelled";
}

/** True when a recorder's final window must be discarded instead of posted. */
export function isCancelledRecordingWindow(input: {
  forceCancel: boolean;
  generation: number;
  currentGeneration: number;
  ended: boolean;
  cancelled: boolean;
}): boolean {
  return (
    input.forceCancel ||
    input.generation !== input.currentGeneration ||
    input.ended ||
    input.cancelled
  );
}

/** Deadlines used by the live bridge and recording window loop. */
export const LIVE_BRIDGE_READY_TIMEOUT_MS = 12_000;
export const STREAM_FINALIZE_TIMEOUT_MS = 2_500;
export const RECORDING_WINDOW_MS = 4_000;
/**
 * The closing reply after a server endCall must eventually release the room.
 * Long enough for normal closing speech, short enough that a stalled TTS
 * request or playback cannot leave the room ending forever.
 */
export const CLOSING_REPLY_TIMEOUT_MS = 20_000;
