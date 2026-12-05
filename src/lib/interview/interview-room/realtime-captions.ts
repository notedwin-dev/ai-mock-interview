/**
 * Pure caption reduction for the realtime interview room. The room owns the
 * LiveKit transport; these functions decide which frame wins and which line is
 * the newest for each speaker.
 */

export type CaptionSpeaker = "agent" | "candidate";

/** One caption frame, keyed by its stable provider item id. */
export type CaptionFrame = {
  speaker: CaptionSpeaker;
  itemId: string;
  text: string;
  isFinal: boolean;
  /** Producer-supplied content order for this item (not arrival order). */
  revision?: number;
  /** Monotonic arrival order, used to pick the newest line per speaker. */
  sequence: number;
};

/** A parsed caption packet before the room assigns its arrival sequence. */
export type CaptionFrameInput = Omit<CaptionFrame, "sequence">;

export function isCaptionSpeaker(value: unknown): value is CaptionSpeaker {
  return value === "agent" || value === "candidate";
}

export function normalizeCaptionRevision(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Validate a LiveKit caption packet. Malformed or incomplete packets are
 * ignored so they can never clear or corrupt a live caption line.
 */
export function parseCaptionFramePacket(payload: unknown): CaptionFrameInput | null {
  if (!payload || typeof payload !== "object") return null;
  const parsed = payload as {
    speaker?: unknown;
    itemId?: unknown;
    text?: unknown;
    isFinal?: unknown;
    revision?: unknown;
  };
  if (
    !isCaptionSpeaker(parsed.speaker) ||
    typeof parsed.itemId !== "string" ||
    parsed.itemId.length === 0 ||
    typeof parsed.text !== "string" ||
    typeof parsed.isFinal !== "boolean"
  ) {
    return null;
  }
  return {
    speaker: parsed.speaker,
    itemId: parsed.itemId,
    text: parsed.text,
    isFinal: parsed.isFinal,
    revision: normalizeCaptionRevision(parsed.revision),
  };
}

/**
 * Apply a caption frame: same id replaces old text; stale drafts lose.
 * `sequence` is arrival order only — the producer's per-item `revision` is
 * the sole ordering signal for competing drafts of the same item.
 */
export function applyCaptionFrame(
  current: Record<string, CaptionFrame>,
  frame: CaptionFrameInput,
  sequence: number,
): Record<string, CaptionFrame> {
  const previous = current[frame.itemId];
  // A late draft must never overwrite a final for the same item.
  if (previous?.isFinal && !frame.isFinal) return current;
  if (previous) {
    // Reject older content: arrival sequence is not content order.
    if (
      frame.revision !== undefined &&
      previous.revision !== undefined &&
      frame.revision < previous.revision
    ) {
      return current;
    }
    // A shorter non-final frame is only a valid auto-correction when the
    // producer's revision proves it is newer than the held draft.
    if (
      !frame.isFinal &&
      frame.text.length < previous.text.length &&
      !(
        frame.revision !== undefined &&
        previous.revision !== undefined &&
        frame.revision > previous.revision
      )
    ) {
      return current;
    }
  }
  return { ...current, [frame.itemId]: { ...frame, sequence } };
}

/** Newest frame for a speaker across all turns (finals and drafts alike). */
export function latestCaption(
  captions: Record<string, CaptionFrame>,
  speaker: CaptionSpeaker,
): string {
  let newest: CaptionFrame | null = null;
  for (const frame of Object.values(captions)) {
    if (frame.speaker !== speaker) continue;
    if (!newest || frame.sequence > newest.sequence) newest = frame;
  }
  return newest?.text ?? "";
}

/**
 * Guards the periodic transcript poll: at most one request in flight, and only
 * the newest request may replace the displayed messages.
 */
export function createTranscriptPollGuard() {
  let inFlight = false;
  let request = 0;
  return {
    /** Returns the request id to apply, or null when a poll is in flight. */
    begin(): number | null {
      if (inFlight) return null;
      inFlight = true;
      request += 1;
      return request;
    },
    end(): void {
      inFlight = false;
    },
    isLatest(id: number): boolean {
      return id === request;
    },
  };
}
