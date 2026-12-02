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
