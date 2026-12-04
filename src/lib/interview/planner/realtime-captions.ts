/**
 * Pure caption reduction for the realtime planner. The room keeps transport
 * state (native text streams, live-item ownership); these functions decide
 * which frame wins and which line is shown.
 */

export type CaptionSpeaker = "agent" | "candidate";

/** One data-channel caption, keyed by the worker's stable `itemId`. */
export interface TrackedCaption {
  speaker: CaptionSpeaker;
  text: string;
  isFinal: boolean;
  /** Producer content order for this item (not transport arrival order). */
  revision?: number;
  sequence: number;
}

export interface CaptionFrameInput {
  speaker: CaptionSpeaker;
  itemId: string;
  text: string;
  isFinal: boolean;
  revision?: number;
  sequence: number;
}

export interface CaptionPacket {
  speaker: CaptionSpeaker;
  text: string;
  isFinal: boolean;
  revision?: number;
  /** Null for older workers that omit `itemId` (legacy display path). */
  itemId: string | null;
}

export type ParsedCaptionPacket =
  | { kind: "done" }
  | { kind: "caption"; packet: CaptionPacket }
  | { kind: "invalid" };

export function isCaptionSpeaker(value: unknown): value is CaptionSpeaker {
  return value === "agent" || value === "candidate";
}

export function normalizeCaptionRevision(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function parseCaptionPacket(parsed: unknown): ParsedCaptionPacket {
  if (!parsed || typeof parsed !== "object") return { kind: "invalid" };
  const data = parsed as {
    speaker?: unknown;
    itemId?: unknown;
    text?: unknown;
    isFinal?: unknown;
    revision?: unknown;
    done?: unknown;
  };
  if (data.done) return { kind: "done" };
  if (!isCaptionSpeaker(data.speaker) || typeof data.text !== "string") {
    return { kind: "invalid" };
  }
  return {
    kind: "caption",
    packet: {
      speaker: data.speaker,
      text: data.text,
      isFinal: data.isFinal === true,
      revision: normalizeCaptionRevision(data.revision),
      itemId:
        typeof data.itemId === "string" && data.itemId.length > 0 ? data.itemId : null,
    },
  };
}

/**
 * Applies one frame to the per-item store. A late draft must never overwrite a
 * final or a retraction, a stale revision is ignored, and a shorter non-final
 * correction is only accepted when a newer revision proves it is an update.
 * Returns the original store when the frame loses.
 */
export function applyTrackedCaption(
  current: Record<string, TrackedCaption>,
  frame: CaptionFrameInput,
): Record<string, TrackedCaption> {
  // Own-property lookup: an item id such as "constructor" must start as a
  // draft instead of resolving to an inherited Object member.
  const previous = Object.hasOwn(current, frame.itemId) ? current[frame.itemId] : undefined;
  if (previous) {
    if (previous.isFinal && !frame.isFinal) return current;
    if (
      frame.revision !== undefined &&
      previous.revision !== undefined &&
      frame.revision < previous.revision
    ) {
      return current; // stale content order
    }
    if (
      !frame.isFinal &&
      frame.text.length < previous.text.length &&
      !(
        frame.revision !== undefined &&
        previous.revision !== undefined &&
        frame.revision > previous.revision
      )
    ) {
      return current; // shorter correction without a newer revision
    }
  }
  return {
    ...current,
    [frame.itemId]: {
      speaker: frame.speaker,
      text: frame.text,
      isFinal: frame.isFinal,
      revision: frame.revision,
      sequence: frame.sequence,
    },
  };
}

/** Newest non-empty item across all turns. */
export function latestTrackedCaption(
  items: Record<string, TrackedCaption>,
): { id: string; frame: TrackedCaption } | null {
  let latest: TrackedCaption | null = null;
  let latestId: string | null = null;
  for (const [itemId, frame] of Object.entries(items)) {
    if (frame.text.length === 0) continue;
    if (!latest || frame.sequence > latest.sequence) {
      latest = frame;
      latestId = itemId;
    }
  }
  return latest && latestId ? { id: latestId, frame: latest } : null;
}

/** Newest planner line in the item store, or null when there is none. */
export function latestPlannerCaption(items: Record<string, TrackedCaption>): string | null {
  let latestPlanner: TrackedCaption | null = null;
  for (const frame of Object.values(items)) {
    if (frame.text.length === 0) continue;
    if (
      frame.speaker === "agent" &&
      (!latestPlanner || frame.sequence > latestPlanner.sequence)
    ) {
      latestPlanner = frame;
    }
  }
  return latestPlanner ? latestPlanner.text : null;
}

export interface NativeCaption {
  owner: string;
  speaker: CaptionSpeaker;
  text: string;
}

export interface LegacyCaption {
  speaker: CaptionSpeaker;
  text: string;
}

export interface LiveCaptionSelection {
  owner: string | null;
  caption: { speaker: CaptionSpeaker; text: string } | null;
}

/**
 * Resolve the single live caption. Ownership is tracked across BOTH caption
 * sources: a retraction must never recompute the panel from items alone and
 * wipe an unrelated native/legacy line.
 */
export function selectLiveCaption(input: {
  items: Record<string, TrackedCaption>;
  liveOwner: string | null;
  nativeCaption: NativeCaption | null;
  legacyCaption: LegacyCaption | null;
}): LiveCaptionSelection {
  const { items, liveOwner, nativeCaption, legacyCaption } = input;

  // A caption owned by the native stream is unaffected by item traffic:
  // only that stream's next delta (or its cancellation) replaces it.
  if (liveOwner && nativeCaption && liveOwner === nativeCaption.owner) {
    return {
      owner: liveOwner,
      caption: { speaker: nativeCaption.speaker, text: nativeCaption.text },
    };
  }
  if (liveOwner === "legacy" && legacyCaption) {
    return { owner: liveOwner, caption: legacyCaption };
  }
  if (liveOwner?.startsWith("item:")) {
    const owned = items[liveOwner.slice("item:".length)];
    if (owned && owned.text.length > 0) {
      return {
        owner: liveOwner,
        caption: { speaker: owned.speaker, text: owned.text },
      };
    }
  }
  // The owner was retracted (or never keyed): fall back to the newest
  // remaining item, then the native stream, then nothing.
  const latest = latestTrackedCaption(items);
  if (latest) {
    return {
      owner: `item:${latest.id}`,
      caption: { speaker: latest.frame.speaker, text: latest.frame.text },
    };
  }
  if (nativeCaption && nativeCaption.text.length > 0) {
    return {
      owner: nativeCaption.owner,
      caption: { speaker: nativeCaption.speaker, text: nativeCaption.text },
    };
  }
  return { owner: null, caption: null };
}
