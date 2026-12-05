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
  if (last && last.speaker === next.speaker && last.text === text) return current;
  return [...current, { speaker: next.speaker, text }];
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
  return { committed, active: { speaker: next.speaker, text: next.text } };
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
 * Newest-last conversation from an item-keyed caption store. Each item id
 * contributes exactly one line, so a streaming draft updates in place instead
 * of stacking duplicates.
 */
export function orderedCaptionLines(
  frames: Readonly<
    Record<string, { speaker: CaptionSpeaker; text: string; sequence: number }>
  >,
): CaptionConversationLine[] {
  return Object.values(frames)
    .filter((frame) => frame.text.trim().length > 0)
    .sort((a, b) => a.sequence - b.sequence)
    .map((frame) => ({ speaker: frame.speaker, text: frame.text }));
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
