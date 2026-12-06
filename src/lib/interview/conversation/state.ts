/**
 * Pure conversation state for every surface and every transport.
 *
 * A reducer over `ConversationEvent` plus selectors. It knows nothing about
 * providers, models, sockets or React: adapters turn their own stream into
 * events, this module turns events into one observable conversation, and the
 * hook decides when to ask the adapter for something.
 *
 * Every update returns a new object (and a new array where a collection
 * changes); the input state is never mutated.
 */

import type {
  ConversationErrorInfo,
  ConversationEvent,
  ConversationLine,
  ConversationStatus,
  TurnSource,
} from "./contract";

/**
 * One answer the candidate committed. Identity is the submission id when the
 * caller supplies one; otherwise it falls back to text plus source.
 */
export interface CommittedTurn {
  text: string;
  source: TurnSource;
  /** Identity of this submission when the caller had one. */
  id?: string;
}

/** Everything a surface can observe, derived only from events. */
export interface ConversationState {
  status: ConversationStatus;
  /** Ordered oldest first; may end with one or more partial lines. */
  lines: ConversationLine[];
  speaking: boolean;
  error: ConversationErrorInfo | null;
  readyToFinish: boolean;
  committedTurns: CommittedTurn[];
}

export function initialConversationState(): ConversationState {
  return {
    status: "idle",
    lines: [],
    speaking: false,
    error: null,
    readyToFinish: false,
    committedTurns: [],
  };
}

function isBlank(text: string): boolean {
  return text.trim().length === 0;
}

/** Done and error both end the conversation and release the speaking flag. */
function endsConversation(status: ConversationStatus): boolean {
  return status === "done" || status === "error";
}

function interviewerLine(text: string, itemId: string | undefined): ConversationLine {
  return itemId === undefined
    ? { speaker: "interviewer", text, final: true }
    : { speaker: "interviewer", text, final: true, itemId };
}

function reduceCaption(
  state: ConversationState,
  event: Extract<ConversationEvent, { type: "caption" }>,
): ConversationState {
  if (isBlank(event.text)) return state;
  const text = event.text.trim();

  if (event.itemId === undefined) {
    // No transport identity, so there is nothing to update in place.
    return {
      ...state,
      lines: [...state.lines, { speaker: event.speaker, text, final: event.final }],
    };
  }

  const index = state.lines.findIndex((line) => line.itemId === event.itemId);
  if (index < 0) {
    return {
      ...state,
      lines: [
        ...state.lines,
        { speaker: event.speaker, text, final: event.final, itemId: event.itemId },
      ],
    };
  }

  // A final line may not be revised: a replayed final item, or a partial that
  // arrives after its final (late packet), is dropped rather than duplicated.
  if (state.lines[index].final) return state;

  const lines = [...state.lines];
  lines[index] = {
    speaker: event.speaker,
    text,
    final: event.final,
    itemId: event.itemId,
  };
  return { ...state, lines };
}

function reduceReply(
  state: ConversationState,
  event: Extract<ConversationEvent, { type: "reply" }>,
): ConversationState {
  if (isBlank(event.text)) return state;
  const text = event.text.trim();

  if (event.itemId !== undefined) {
    const index = state.lines.findIndex((line) => line.itemId === event.itemId);
    if (index >= 0) {
      const lines = [...state.lines];
      lines[index] = interviewerLine(text, event.itemId);
      return { ...state, lines };
    }
  }

  return {
    ...state,
    lines: [...state.lines, interviewerLine(text, event.itemId)],
  };
}

function reduceRetract(
  state: ConversationState,
  event: Extract<ConversationEvent, { type: "retract" }>,
): ConversationState {
  // Removal is by identity only. Nothing is restored in place of the line: a
  // retracted active caption must not make an older line reappear.
  const index = state.lines.findIndex((line) => line.itemId === event.itemId);
  if (index < 0) return state;
  return {
    ...state,
    lines: state.lines.filter((line) => line.itemId !== event.itemId),
  };
}

function reduceTurnCommitted(
  state: ConversationState,
  event: Extract<ConversationEvent, { type: "turnCommitted" }>,
): ConversationState {
  if (isBlank(event.text)) return state;
  const text = event.text.trim();
  // A submission id is authoritative: the same id is a replay. Without one,
  // only an earlier id-less commit of the same words and source is a repeat;
  // a later identical answer (the candidate really said "Yes" again) is kept.
  const isReplay =
    event.id !== undefined
      ? state.committedTurns.some((turn) => turn.id === event.id)
      : state.committedTurns.some(
          (turn) =>
            turn.id === undefined &&
            turn.text === text &&
            turn.source === event.source,
        );
  if (isReplay) return state;

  const turn: CommittedTurn = { text, source: event.source };
  if (event.id !== undefined) turn.id = event.id;
  return {
    ...state,
    committedTurns: [...state.committedTurns, turn],
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled conversation event: ${JSON.stringify(value)}`);
}

/**
 * Apply one event. Total over the event union, so every adapter event has a
 * defined effect and adapters cannot smuggle behaviour in through an unhandled
 * case.
 *
 * Terminal `done`/`error` is intentionally not sticky: a later `status` event
 * is applied as-is. Events must stop at the end of the conversation, so a late
 * status is an adapter ordering bug; masking it here would hide that bug.
 */
export function reduceConversation(
  state: ConversationState,
  event: ConversationEvent,
): ConversationState {
  switch (event.type) {
    case "status":
      return {
        ...state,
        status: event.status,
        speaking: endsConversation(event.status) ? false : state.speaking,
      };

    case "opening":
      // The interviewer opens; there is deliberately no way to open as the
      // candidate, so no synthetic candidate line can be recorded.
      if (isBlank(event.text)) return state;
      return {
        ...state,
        lines: [...state.lines, interviewerLine(event.text.trim(), undefined)],
      };

    case "caption":
      return reduceCaption(state, event);

    case "reply":
      return reduceReply(state, event);

    case "retract":
      return reduceRetract(state, event);

    case "speaking":
      return { ...state, speaking: event.speaking };

    case "turnCommitted":
      return reduceTurnCommitted(state, event);

    case "readyToFinish":
      return { ...state, readyToFinish: true };

    case "done":
      return { ...state, status: "done", speaking: false };

    case "error":
      return { ...state, status: "error", error: event.error, speaking: false };

    default:
      return assertNever(event);
  }
}

/** Ordered copy, oldest first. Callers may sort or slice without mutating state. */
export function conversationLines(state: ConversationState): ConversationLine[] {
  return state.lines.slice();
}

/** Newest candidate line, partial or final, or null when none exists. */
export function latestCandidateCaption(state: ConversationState): ConversationLine | null {
  for (let index = state.lines.length - 1; index >= 0; index -= 1) {
    const line = state.lines[index];
    if (line.speaker === "candidate") return { ...line };
  }
  return null;
}

/** Newest interviewer line, partial or final, or null when none exists. */
export function latestInterviewerLine(state: ConversationState): ConversationLine | null {
  for (let index = state.lines.length - 1; index >= 0; index -= 1) {
    const line = state.lines[index];
    if (line.speaker === "interviewer") return { ...line };
  }
  return null;
}

/** The candidate may submit only while the conversation can accept an answer. */
export function canSubmit(state: ConversationState): boolean {
  return (
    state.status === "ready" ||
    state.status === "listening" ||
    state.status === "thinking"
  );
}

/** Work is in flight: audio playing, or a transport turn being prepared. */
export function isBusy(state: ConversationState): boolean {
  if (state.speaking) return true;
  return (
    state.status === "connecting" ||
    state.status === "thinking" ||
    state.status === "finishing"
  );
}

/**
 * Half-duplex at the state level: the microphone is never allowed while the
 * interviewer is speaking or while the conversation is ending or over.
 */
export function micAllowed(state: ConversationState): boolean {
  if (state.speaking) return false;
  return (
    state.status !== "finishing" &&
    state.status !== "done" &&
    state.status !== "error"
  );
}

/**
 * The status a mic toggle implies, or the current status when it implies
 * nothing. Turning the mic on only starts listening where an answer is
 * accepted; turning it off only leaves listening.
 */
export function statusAfterMic(
  state: ConversationState,
  on: boolean,
): ConversationStatus {
  if (on) return canSubmit(state) ? "listening" : state.status;
  return state.status === "listening" ? "ready" : state.status;
}
