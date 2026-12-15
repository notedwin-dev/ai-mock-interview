/**
 * Shared caption transcript shaping for the realtime planner and interview.
 *
 * The two realtime transports expose different caption stores: the planner
 * writes one live caption at a time (so it commits when the speaker changes),
 * while the interview room keeps an item-keyed frame map (so it derives the
 * order from each frame's arrival sequence). This module owns the common rules
 * only: ignore blank and exact-repeat lines, keep an ordered conversation, and
 * label/slice it for the shell.
 */

export type CaptionSpeaker = "agent" | "candidate";

/** One spoken line, still keyed by the transport's speaker role. */
export interface CaptionConversationLine {
  speaker: CaptionSpeaker;
  text: string;
  /** Transport item that produced the line; a retraction matches on it. */
  itemId?: string;
}

/**
 * Append-only conversation plus the line that is still being spoken. A line is
 * committed when the speaker changes (see `applyCaptionLine`) or when the
 * transport signals the line is final (see `commitActiveCaption`).
 */
export interface CaptionConversationState {
  committed: CaptionConversationLine[];
  active: CaptionConversationLine | null;
}

export function emptyCaptionConversation(): CaptionConversationState {
  return { committed: [], active: null };
}

/** Append a committed line, skipping blank text and an exact repeat. */
export function appendCaptionLine(
  current: CaptionConversationLine[],
  next: CaptionConversationLine,
): CaptionConversationLine[] {
  const text = next.text.trim();
  if (!text) return current;
  const last = current[current.length - 1];
  // Two finalized items can carry the same words ("Yes"); only a repeat of the
  // same item is a duplicate. Item-less frames keep the text-only check.
  if (
    last &&
    last.speaker === next.speaker &&
    last.text === text &&
    (last.itemId === undefined || next.itemId === undefined || last.itemId === next.itemId)
  ) {
    return current;
  }
  const line: CaptionConversationLine = { speaker: next.speaker, text };
  if (next.itemId !== undefined) line.itemId = next.itemId;
  return [...current, line];
}

/**
 * Show a live caption. A different speaker commits the previous line first,
 * so the conversation keeps every turn instead of replacing the last one.
 */
export function applyCaptionLine(
  state: CaptionConversationState,
  next: CaptionConversationLine,
): CaptionConversationState {
  const text = next.text.trim();
  if (!text) return state;
  const committed =
    state.active && state.active.speaker !== next.speaker
      ? appendCaptionLine(state.committed, state.active)
      : state.committed;
  const active: CaptionConversationLine = { speaker: next.speaker, text: next.text };
  if (next.itemId !== undefined) active.itemId = next.itemId;
  return { committed, active };
}

/**
 * Drop a retracted transport item without committing anything. Only that
 * item's committed line is removed; an active line owned by another item (or
 * by the native/legacy stream) is left on screen. A retracted active line is
 * cleared rather than appended, so an abandoned draft never becomes a turn.
 */
export function retractCaptionLine(
  state: CaptionConversationState,
  itemId: string,
): CaptionConversationState {
  const committed = state.committed.filter((line) => line.itemId !== itemId);
  const active = state.active?.itemId === itemId ? null : state.active;
  if (committed.length === state.committed.length && active === state.active) return state;
  return { committed, active };
}

/** Commit the line still on screen (final packet, generation completion). */
export function commitActiveCaption(
  state: CaptionConversationState,
): CaptionConversationState {
  if (!state.active) return state;
  return {
    committed: appendCaptionLine(state.committed, state.active),
    active: null,
  };
}

/** Full conversation, including the live line, newest last. */
export function conversationLines(
  state: CaptionConversationState,
): CaptionConversationLine[] {
  if (!state.active || state.active.text.trim().length === 0) return state.committed;
  return appendCaptionLine(state.committed, state.active);
}

/**
 * Merge the persisted transcript with the live caption conversation for the
 * overlay. Persisted turns are always kept; a live caption is appended only
 * when no persisted turn already represents it. A caption id identifies its own
 * turn, so a truncated live copy still matches (text matching alone cannot),
 * and a repeated phrase ("Yes") maps to the turn it belongs to. Text matching
 * remains as the fallback for turns persisted before captions carried ids.
 * Matching starts from the newest persisted turn so a repeated phrase resolves
 * to its nearest occurrence instead of being dropped as an old duplicate.
 */
export function reconcileCaptionHistory(
  persisted: readonly CaptionConversationLine[],
  live: readonly CaptionConversationLine[],
): CaptionConversationLine[] {
  const matched = persisted.map(() => false);
  const appended: CaptionConversationLine[] = [];
  const findMatch = (line: CaptionConversationLine, byId: boolean): number => {
    const text = line.text.trim();
    for (let index = persisted.length - 1; index >= 0; index -= 1) {
      if (matched[index]) continue;
      const candidate = persisted[index];
      if (candidate.speaker !== line.speaker) continue;
      if (byId) {
        if (!line.itemId || candidate.itemId !== line.itemId) continue;
      } else if (candidate.text.trim() !== text) {
        continue;
      }
      return index;
    }
    return -1;
  };
  for (const line of live) {
    if (!line.text.trim()) continue;
    // Identity first, then text: an id match survives truncation and repeats.
    let match = findMatch(line, true);
    if (match < 0) match = findMatch(line, false);
    if (match >= 0) {
      matched[match] = true;
    } else {
      appended.push({ speaker: line.speaker, text: line.text.trim(), itemId: line.itemId });
    }
  }
  return [...persisted, ...appended];
}

/**
 * Newest-last conversation from an item-keyed caption store. Each item id
 * contributes exactly one line, so a streaming draft updates in place instead
 * of stacking duplicates. The item id is kept on the line so reconciliation can
 * match it against the persisted turn by identity (the agent truncates the live
 * caption, so a long answer never matches by text).
 */
export function orderedCaptionLines(
  frames: Readonly<
    Record<string, { speaker: CaptionSpeaker; text: string; sequence: number }>
  >,
): CaptionConversationLine[] {
  return Object.entries(frames)
    .filter(([, frame]) => frame.text.trim().length > 0)
    .sort(([, a], [, b]) => a.sequence - b.sequence)
    .map(([itemId, frame]) => ({
      speaker: frame.speaker,
      text: frame.text,
      itemId,
    }));
}

/**
 * Map speaker roles to the shell's transcript labels. `agentLabel` is the
 * room's own wording ("AI Interviewer" for the planner, "AI" for the room).
 */
export function captionTranscriptLines(
  lines: readonly CaptionConversationLine[],
  agentLabel: string,
  limit?: number,
): { speaker: string; text: string }[] {
  const mapped = lines.map((line) => ({
    speaker: line.speaker === "candidate" ? "You" : agentLabel,
    text: line.text,
  }));
  return limit === undefined ? mapped : mapped.slice(-limit);
}
