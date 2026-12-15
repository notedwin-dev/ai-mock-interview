/**
 * Conversation projection: the one way a list of conversation lines becomes
 * what the transcript panel and the overlay render.
 *
 * Both surfaces (the interview planner and the mock interview room) and both
 * transports (composed ASR+LLM+TTS and realtime speech-to-speech) build the
 * same `ConversationLine[]`. Everything in this module is a pure function over
 * that list: no React, no providers, no transport, no fetching. A provider
 * difference must never influence a projection branch.
 *
 * Labels are fixed here so the two surfaces cannot drift: the interviewer is
 * always "AI Interviewer" and the candidate is always "You".
 */
import type { ConversationLine } from "./contract";

export interface ProjectedLine {
  /** Display label, never a provider role. */
  speaker: string;
  text: string;
  /** True while the line may still be revised; the UI styles it differently. */
  partial: boolean;
  /** Stable transport identity, when the line has one. */
  itemId?: string;
}

export interface OverlayProjection {
  open: boolean;
  headingId: "live-transcript-heading";
  emptyMessage: string;
  /** The full conversation in order, oldest first. */
  lines: ProjectedLine[];
}

/**
 * A turn as persisted by the server. Older rows have no item id, so they can
 * only be matched by speaker and text.
 */
export interface PersistedTurn {
  speaker: ConversationLine["speaker"];
  text: string;
  itemId?: string;
}

export const SPEAKER_LABELS = {
  interviewer: "AI Interviewer",
  candidate: "You",
} as const satisfies Record<ConversationLine["speaker"], string>;

export const EMPTY_CONVERSATION_MESSAGE = "The conversation will appear here as it happens.";

/** The single label for a speaker, shared by the panel and the overlay. */
export function speakerLabel(speaker: ConversationLine["speaker"]): string {
  return SPEAKER_LABELS[speaker];
}

/** Copy a line, dropping an absent item id instead of writing `undefined`. */
function copyLine(line: ConversationLine): ConversationLine {
  const next: ConversationLine = {
    speaker: line.speaker,
    text: line.text,
    final: line.final,
  };
  if (line.itemId !== undefined) next.itemId = line.itemId;
  return next;
}

/**
 * Project one visible line. Blank text is not visible, so callers filter with
 * `isVisible` before projecting.
 */
function projectLine(line: ConversationLine): ProjectedLine {
  const projected: ProjectedLine = {
    speaker: speakerLabel(line.speaker),
    text: line.text.trim(),
    partial: !line.final,
  };
  if (line.itemId !== undefined) projected.itemId = line.itemId;
  return projected;
}

function isVisible(line: ConversationLine): boolean {
  return line.text.trim().length > 0;
}

/** Project every non-empty line, keeping order. */
function projectVisible(lines: readonly ConversationLine[]): ProjectedLine[] {
  const projected: ProjectedLine[] = [];
  for (const line of lines) {
    if (isVisible(line)) projected.push(projectLine(line));
  }
  return projected;
}

/**
 * The always-visible panel: the newest `limit` lines, oldest first.
 *
 * A partial caption is shown (marked `partial`) so the candidate sees words as
 * they arrive. A blank line is skipped so a retraction or an empty frame never
 * renders an empty bubble or consumes a panel slot.
 */
export function panelLines(lines: readonly ConversationLine[], limit = 2): ProjectedLine[] {
  const projected = projectVisible(lines);
  const count = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : projected.length;
  if (count === 0) return [];
  return projected.slice(-count);
}

/**
 * The overlay model: the whole conversation in arrival order. `open` is the
 * caller's overlay state, passed through unchanged.
 */
export function overlayModel(
  lines: readonly ConversationLine[],
  open = false,
): OverlayProjection {
  return {
    open,
    headingId: "live-transcript-heading",
    emptyMessage: EMPTY_CONVERSATION_MESSAGE,
    lines: projectVisible(lines),
  };
}

function persistedLine(turn: PersistedTurn): ConversationLine {
  const line: ConversationLine = {
    speaker: turn.speaker,
    text: turn.text,
    final: true,
  };
  if (turn.itemId !== undefined) line.itemId = turn.itemId;
  return line;
}

/**
 * Find the persisted turn a live line already represents. Identity comes first
 * because transports truncate long captions, so text can differ even though it
 * is the same turn. Text is the fallback for rows stored before captions
 * carried ids. Matching starts at the newest turn so a repeated phrase ("Yes")
 * resolves to its nearest occurrence.
 */
function findPersistedMatch(
  persisted: readonly ConversationLine[],
  matched: readonly boolean[],
  line: ConversationLine,
  text: string,
): number {
  if (line.itemId !== undefined) {
    for (let index = persisted.length - 1; index >= 0; index -= 1) {
      if (matched[index]) continue;
      const candidate = persisted[index]!;
      if (candidate.speaker !== line.speaker) continue;
      if (candidate.itemId !== line.itemId) continue;
      return index;
    }
  }
  for (let index = persisted.length - 1; index >= 0; index -= 1) {
    if (matched[index]) continue;
    const candidate = persisted[index]!;
    if (candidate.speaker !== line.speaker) continue;
    // Only rows stored before captions carried ids may be matched by text. An
    // id-bearing turn is a distinct answer even when its words repeat, so a
    // live line with a new id must never be absorbed by an older stored turn.
    if (candidate.itemId !== undefined) continue;
    if (candidate.text.trim() !== text) continue;
    return index;
  }
  return -1;
}

/** What makes two live arrivals the same line rather than two turns. */
function liveKey(line: ConversationLine, text: string): string {
  return line.itemId !== undefined
    ? `id:${line.itemId}`
    : `text:${line.speaker}:${text}`;
}

/**
 * Merge persisted turns with live caption lines.
 *
 * Persisted turns are always kept, in their stored order. A live line that is
 * already represented by a persisted turn is not appended again; a live line
 * with no persisted counterpart is appended once, in arrival order. Matching by
 * item id survives truncation, which is what stops a long persisted answer
 * from appearing twice after the room reloads or the caption echoes back.
 *
 * A repeated live line with the same item id is the same turn and is dropped.
 * Two distinct item ids are distinct turns even when their words match, so a
 * repeated identical answer is kept.
 */
export function reconcile(
  persisted: readonly PersistedTurn[],
  live: readonly ConversationLine[],
): ConversationLine[] {
  const merged = persisted.map(persistedLine);
  const matched = merged.map(() => false);
  const appended: ConversationLine[] = [];
  const seen = new Set<string>();

  for (const line of live) {
    const text = line.text.trim();
    if (text.length === 0) continue;

    const key = liveKey(line, text);
    if (seen.has(key)) continue;
    seen.add(key);

    const index = findPersistedMatch(merged, matched, line, text);
    if (index >= 0) {
      matched[index] = true;
      continue;
    }
    appended.push(copyLine(line));
  }

  return [...merged, ...appended];
}

/**
 * Update a streaming caption in place.
 *
 * A caption with the same item id replaces its existing line instead of
 * appending a second copy. An id-less stream updates the last line while it is
 * still partial and from the same speaker. A final line is never downgraded to
 * a partial one.
 */
export function nextCaption(
  current: ConversationLine[],
  incoming: ConversationLine,
): ConversationLine[] {
  if (incoming.text.trim().length === 0) return current;

  let index = -1;
  if (incoming.itemId !== undefined) {
    for (let cursor = current.length - 1; cursor >= 0; cursor -= 1) {
      if (current[cursor]!.itemId === incoming.itemId) {
        index = cursor;
        break;
      }
    }
  } else {
    const last = current[current.length - 1];
    if (
      last &&
      last.itemId === undefined &&
      last.speaker === incoming.speaker &&
      !last.final
    ) {
      index = current.length - 1;
    }
  }

  const next = copyLine(incoming);
  if (index < 0) return [...current, next];

  const existing = current[index]!;
  if (existing.final && !incoming.final) return current;
  if (
    existing.speaker === next.speaker &&
    existing.text === next.text &&
    existing.final === next.final &&
    existing.itemId === next.itemId
  ) {
    return current;
  }

  const updated = current.slice();
  updated[index] = next;
  return updated;
}
