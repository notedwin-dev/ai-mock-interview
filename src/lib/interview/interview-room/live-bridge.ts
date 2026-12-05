/**
 * Pure protocol state for the composed interview's SSE transcription bridge.
 * The room owns the EventSource and server calls; these functions parse events
 * and decide the stream-id transition on the first `ready` and on reconnect.
 */

export type LiveBridgeEvent =
  | { type: "ready"; streamId: string }
  | { type: "partial"; text: string }
  | { type: "transcript"; text: string }
  /** Provider turn boundary; `decisive` means the semantic gate closed the
   *  answer and the client may commit it. */
  | { type: "final"; decisive: boolean; revision?: number }
  /** The semantic gate examined a boundary and kept the answer open. */
  | { type: "holding"; revision?: number }
  | { type: "error"; message?: string }
  | { type: "unknown" };

/** Parse one SSE data payload without trusting its shape. */
export function parseLiveBridgeEvent(raw: string): LiveBridgeEvent {
  try {
    const data = JSON.parse(raw) as {
      type?: unknown;
      streamId?: unknown;
      text?: unknown;
      message?: unknown;
      decisive?: unknown;
      revision?: unknown;
    };
    if (data.type === "ready" && typeof data.streamId === "string" && data.streamId.length > 0) {
      return { type: "ready", streamId: data.streamId };
    }
    if (data.type === "partial" && typeof data.text === "string" && data.text.length > 0) {
      return { type: "partial", text: data.text };
    }
    if (data.type === "transcript" && typeof data.text === "string" && data.text.length > 0) {
      return { type: "transcript", text: data.text };
    }
    if (data.type === "final") {
      return {
        type: "final",
        decisive: data.decisive === true,
        revision: typeof data.revision === "number" ? data.revision : undefined,
      };
    }
    if (data.type === "holding") {
      return {
        type: "holding",
        revision: typeof data.revision === "number" ? data.revision : undefined,
      };
    }
    if (data.type === "error") {
      return {
        type: "error",
        message: typeof data.message === "string" ? data.message : undefined,
      };
    }
    return { type: "unknown" };
  } catch {
    return { type: "unknown" };
  }
}

export interface LiveBridgeStreamTransition {
  /** The stream id that was active before this ready event, if any. */
  previousStreamId: string | null;
  /** The stream id every queued PCM post must target now. */
  streamId: string;
  /** True when this `ready` is a reconnect, not the opening handshake. */
  reconnected: boolean;
}

/**
 * Resolve a `ready` event. The first one opens the bridge; later ones retarget
 * queued PCM posts and release the superseded server stream.
 */
export function nextLiveBridgeStream(
  currentStreamId: string | null,
  ready: boolean,
  nextStreamId: string,
): LiveBridgeStreamTransition {
  return {
    previousStreamId: ready ? currentStreamId : null,
    streamId: nextStreamId,
    reconnected: ready,
  };
}

/**
 * The server stream a reconnect must release, or null when nothing is
 * superseded. Reusing the current id means the bridge recovered on the same
 * stream: deleting it would interrupt the active microphone relay.
 */
export function liveBridgeStreamToRelease(
  transition: LiveBridgeStreamTransition,
): string | null {
  if (!transition.reconnected) return null;
  const previous = transition.previousStreamId;
  if (!previous || previous === transition.streamId) return null;
  return previous;
}

/** Messages surfaced when the opening handshake cannot complete. */
export const LIVE_BRIDGE_CANCELLED_MESSAGE = "Live transcription was cancelled.";
export const LIVE_BRIDGE_TIMEOUT_MESSAGE =
  "Live transcription did not start. Check your connection and try again.";
export const LIVE_BRIDGE_CONNECT_FAILED_MESSAGE =
  "Live transcription connection failed. Check your connection and try again.";
export const LIVE_BRIDGE_LOST_MESSAGE = "Live transcription connection lost. Reconnecting…";
export const LIVE_BRIDGE_FAILED_MESSAGE = "Live transcription failed.";
