"use client";

/**
 * @deprecated Superseded by the shared conversation core: `useConversationRoom`
 * with the composed adapter, rendered through `ConversationShell`. Kept
 * temporarily as a reference implementation for the behaviour it encoded
 * (assessment-unit turn binding, barge-in, drain ordering, answer retry).
 * Nothing in the app imports it any more; its own tests still exercise it. Its
 * known gaps - a generic retry instead of a unit-aware one, and no per-answer
 * rebinding - are recorded in the core's deferred list rather than solved here.
 * Do not add features to this file.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EndInterviewButton } from "@/components/interview/EndInterviewButton";
import type { VoiceRoomShellProps } from "@/components/interview/VoiceRoomShell";
import { useStreamingAudio } from "@/components/interview/use-streaming-audio";
import { readStoredDevicePreferences } from "@/lib/interview/device-preferences";
import { TURN_REQUEST_TIMEOUT_MS, withRequestDeadline } from "@/lib/interview/fetch-with-deadline";
import { acquisitionTrackEnabled } from "@/lib/interview/mute-intent";
import type { InvitationView } from "@/lib/interview/invitations";
import { evaluationModeLabel, ASR_SETUP_REQUIRED, ASR_UNAVAILABLE } from "@/lib/interview/labels";
import type { TranscriptEntry } from "@/lib/interview/room";
import {
  abandonAcquiredStream,
  CLOSING_REPLY_TIMEOUT_MS,
  isCancelledRecordingWindow,
  LIVE_BRIDGE_READY_TIMEOUT_MS,
  RECORDING_WINDOW_MS,
  STREAM_FINALIZE_TIMEOUT_MS,
  startPcmRelay,
  toBase64,
  waitForSettlement,
  withDeadline,
  type BridgeOpenResult,
} from "@/lib/interview/interview-room/capture";
import {
  canAcceptLiveBridgeEvent,
  canPostLiveTranscript,
  liveBridgeEventOwnsUi,
  liveTranscriptAdmission,
  loadedTranscriptStillApplies,
  shouldClearSpeakingAfterPlaybackFailure,
  typedAnswerForm,
} from "@/lib/interview/interview-room/room-guards";
import {
  assertPcmUploadOk,
  createBoundedPcmUploader,
  type PcmUploadFailure,
  mergePcmBase64,
} from "@/lib/interview/interview-room/pcm-upload";
import {
  LIVE_BRIDGE_CANCELLED_MESSAGE,
  LIVE_BRIDGE_CONNECT_FAILED_MESSAGE,
  LIVE_BRIDGE_FAILED_MESSAGE,
  LIVE_BRIDGE_LOST_MESSAGE,
  LIVE_BRIDGE_TIMEOUT_MESSAGE,
  liveBridgeStreamToRelease,
  nextLiveBridgeStream,
  parseLiveBridgeEvent,
} from "@/lib/interview/interview-room/live-bridge";
import { canShowEndedState, endCallPlan } from "@/lib/interview/interview-room/end-call";
import {
  appendPendingSegment,
  EMPTY_PENDING_ANSWER,
  takePendingAnswer,
} from "@/lib/interview/interview-room/pending-answer";
import { canRetryLiveAnswer, interviewTranscriptLines, latestUnitId, messageKindLabel } from "@/lib/interview/interview-room/messages";
import {
  capturedTurnResult,
  createTurnOrderQueue,
  submittedTurnResult,
  type TurnResult,
} from "@/lib/interview/interview-room/turn-order";

/** Turn response body shared by the typed, batch and live answer paths. */
type TurnBody = {
  messages?: TranscriptEntry[];
  error?: { message: string; code?: string };
  endCall?: boolean;
  audioBase64?: string | null;
  /** Format of audioBase64 from the server (Gemini WAV, other wires MP3). */
  audioMimeType?: string | null;
  /** Authoritative deferred-audio eligibility for this reply. A number names
   *  the exact interviewer row `/tts/stream` may play; an explicit null means
   *  no deferred audio (e.g. a closing acknowledgement superseded by a newer
   *  candidate answer). Absent only on legacy/other responses. */
  deferredInterviewerSequenceNumber?: number | null;
};

/** A live answer whose delivery failed, kept with its own idempotency key. */
type LiveRetry = {
  text: string;
  key: string;
  generation: number;
  /** Assessment unit open when the answer was submitted. A retry must not
   *  attach the answer to a different unit if the original one has closed. */
  unitId: string | null;
  lastSequence: number;
};

/** One bridge's captured teardown identity, so a failure after a mic restart
 *  finalizes the old bridge instead of the newer one. */
type LiveBridgeFinalizeScope = {
  generation: number;
  streamId: string | null;
  eventSource: EventSource | null;
  stream: MediaStream | null;
  retarget: ((streamId: string) => void) | null;
};

/**
 * How long a `partial` keeps the interviewer ducked before the gain returns to
 * normal. A backchannel ("uh-huh") is not a barge-in, so it must only lower the
 * interviewer briefly instead of cutting the reply off.
 */
export const PARTIAL_RESTORE_DELAY_MS = 1_200;

/**
 * Quiet-window safety net for a buffered answer whose decisive boundary never
 * arrives (provider outage while the semantic gate runs, or a server without
 * the gate). It must outlast the server's own decision deadline (10 s) so a
 * slow gate resolves into a `final`/`holding` event before this expires, and it
 * is re-armed whenever more speech is recognised: a fixed deadline is not proof
 * that the candidate finished speaking.
 */
export const PENDING_ANSWER_FALLBACK_MS = 12_000;

/** Owner of the buffered answer's fallback deadline. */
interface PendingAnswerFallback {
  generation: number;
  /** Speech-activity counter captured when the deadline was armed. */
  activity: number;
  handle: ReturnType<typeof setTimeout>;
}

/** The quiet-window deadline can flush, wait for more speech, or stand down. */
export type PendingAnswerDeadlineOutcome = "flush" | "rearm" | "drop";

/**
 * Decide what a buffered answer's deadline means when it expires. A fixed
 * deadline is not proof that the candidate finished speaking: if more speech
 * was recognised since it was armed, the answer is still open and the deadline
 * must restart. Ownership is generation-scoped, so a superseded session's
 * deadline can never flush a newer generation's buffer, and a draining bridge
 * owns its own terminal answer.
 */
export function decidePendingAnswerDeadline(input: {
  generation: number;
  armedActivity: number;
  currentActivity: number;
  bufferedGeneration: number;
  draining: boolean;
}): PendingAnswerDeadlineOutcome {
  if (input.draining) return "drop";
  if (input.currentActivity !== input.armedActivity) return "rearm";
  if (input.bufferedGeneration !== input.generation) return "drop";
  return "flush";
}

/** The stream-scoped identity of a voice answer a typed submit superseded. */
export type SupersededVoiceAnswer = {
  generation: number;
  /** The server stream that carried the answer. A reconnect replaces it. */
  streamId: string | null;
};

/**
 * The voice answer a typed submit supersedes, or null when no buffered speech
 * is being dropped. The returned marker is generation- AND stream-scoped:
 * provider segments that still arrive for that answer must not refill the
 * buffer or submit until its decisive boundary closes it. A reconnect replaces
 * the speech stream and never replays the old final, so the marker must not
 * outlive the stream it was armed on. Without buffered text there is no late
 * segment to reject, and text from an older generation was already drained.
 */
export function supersededVoiceAnswerMarker(input: {
  bufferedGeneration: number;
  bufferedText: string;
  currentGeneration: number;
  streamId: string | null;
}): SupersededVoiceAnswer | null {
  if (!input.bufferedText.trim()) return null;
  if (input.bufferedGeneration !== input.currentGeneration) return null;
  return { generation: input.currentGeneration, streamId: input.streamId };
}

/** True when a provider speech event belongs to a typed-superseded answer. */
export function belongsToSupersededVoiceAnswer(
  marker: SupersededVoiceAnswer | null,
  generation: number,
  streamId: string | null,
): boolean {
  return marker !== null && marker.generation === generation && marker.streamId === streamId;
}

/**
 * One live bridge's own stream identity, held in the scope of the callbacks
 * that read its SSE events. The room's shared stream ref is cleared when a
 * mic-off finalize starts, but the provider's trailing transcript still
 * arrives from the stream that emitted it. Supersession checks must therefore
 * compare against the emitting bridge's id rather than the shared ref, which a
 * finalize may already have nulled. A reconnect of the same bridge updates
 * this identity; a replacement bridge starts its own.
 */
export function createLiveBridgeStreamIdentity(initial: string | null = null) {
  let streamId = initial;
  return {
    get: (): string | null => streamId,
    set: (next: string): void => {
      streamId = next;
    },
  };
}

export interface BargeInActions {
  duck: () => void;
  restore: () => void;
  interrupt: () => void;
}

type DuckActions = Pick<BargeInActions, "duck" | "restore">;

export interface BargeInController {
  /** Interim speech: duck briefly, never interrupt the interviewer. */
  partial: (actions: DuckActions) => void;
  /** Server semantic decision: the candidate is taking the turn. */
  yield: (actions: BargeInActions) => void;
  /** Final transcript: safety-net barge-in. */
  transcript: (actions: BargeInActions) => void;
  /** Mic/bridge teardown: drop pending timers and restore normal gain. */
  reset: (actions: DuckActions) => void;
}

/**
 * Client half of server-driven barge-in. The server only emits `yield` when a
 * semantic decision says the candidate is taking the turn; until then a
 * partial merely ducks the interviewer so backchannels stay audible.
 *
 * Actions are passed per call rather than captured so the controller can live
 * for the whole room while always using the current playback handlers.
 */
export function createBargeInController(
  delayMs = PARTIAL_RESTORE_DELAY_MS,
): BargeInController {
  let restoreTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRestoreTimer = () => {
    if (restoreTimer === null) return;
    clearTimeout(restoreTimer);
    restoreTimer = null;
  };
  return {
    partial(actions) {
      actions.duck();
      // Every partial refreshes the window, so continuous speech stays ducked
      // until either the yield/transcript arrives or the timer restores it.
      clearRestoreTimer();
      restoreTimer = setTimeout(() => {
        restoreTimer = null;
        actions.restore();
      }, delayMs);
    },
    yield(actions) {
      clearRestoreTimer();
      actions.restore();
      actions.interrupt();
    },
    transcript(actions) {
      clearRestoreTimer();
      actions.restore();
      actions.interrupt();
    },
    reset(actions) {
      clearRestoreTimer();
      actions.restore();
    },
  };
}

/** True for the server's semantic barge-in event `{"type":"yield"}`. Parsed
 *  here so the room does not depend on the bridge parser exposing the variant. */
export function isLiveBridgeYield(raw: string): boolean {
  try {
    const data = JSON.parse(raw) as { type?: unknown } | null;
    return data?.type === "yield";
  } catch {
    return false;
  }
}

/** One typed answer's stable idempotency key and the assessment unit bound when
 *  its first POST is dispatched. Retries replay both. */
export type TypedAnswerKey = {
  text: string;
  key: string;
  unitId: string | null;
  reused: boolean;
};

/**
 * Bind a typed answer's key/unit at dispatch time. A queued answer may be
 * written while unit A is open but dispatched after a spoken answer opened unit
 * B; binding after the drain/POST gate keeps the first attempt and its retries
 * on the same unit instead of letting the retry replay a stale unit.
 */
export function typedAnswerKeyForDispatch(input: {
  contentText: string;
  pending: { text: string; key: string; unitId: string | null } | null;
  unitId: string | null;
  createKey?: () => string;
}): TypedAnswerKey {
  if (input.pending?.text === input.contentText) {
    return { ...input.pending, reused: true };
  }
  return {
    text: input.contentText,
    key: (input.createKey ?? (() => crypto.randomUUID()))(),
    unitId: input.unitId,
    reused: false,
  };
}

/**
 * Wire body for a typed answer. The unit bound at dispatch travels with the
 * first attempt and every retry, so a retry is checked against the question it
 * actually targeted rather than whichever question is open when it arrives. A
 * first attempt written before any unit existed omits the field so the server
 * can still bind it to the opening question if that question lands first.
 *
 * A retry of that same answer sends an explicit null instead. Null is the
 * binding for "captured before any assessment unit": it is accepted while no
 * unit exists and rejected once one has opened, so the retry cannot be saved
 * against a question that opened after the answer was written. A stored-key
 * replay still ignores the field server-side.
 */
export function typedTurnRequestBody(contentText: string, typedKey: TypedAnswerKey) {
  const body: {
    contentText: string;
    idempotencyKey: string;
    expectedUnitId?: string | null;
  } = {
    contentText,
    idempotencyKey: typedKey.key,
  };
  if (typedKey.unitId !== null) body.expectedUnitId = typedKey.unitId;
  else if (typedKey.reused) body.expectedUnitId = null;
  return body;
}

/**
 * Chooses the interviewer message whose deferred Fish audio may play for a turn.
 *
 * Deferred audio is requested by sequence number, and `/tts/stream` will play
 * any persisted interviewer row. A closing acknowledgement is persisted before
 * the room completes; if a newer candidate answer lands first, the server
 * reports `endCall: false` with no inline audio. Playing the latest interviewer
 * row would then speak a farewell over an interview that is still open.
 *
 * The server now says exactly which reply may play through
 * `deferredInterviewerSequenceNumber`:
 * - an explicit `null` suppresses deferred audio for this turn;
 * - a number selects only that exact interviewer row;
 * - when the field is absent (legacy/other responses), the deferred reply may
 *   only play while its interviewer row is the newest transcript entry. A later
 *   candidate row supersedes it, so no audio is started and the turn is left
 *   for the next reply. A later interviewer row is itself the newer reply — it
 *   is selected instead of the older row, never treated as a safe target for
 *   the superseded one.
 */
export function deferredInterviewerForAudio(
  messages: readonly TranscriptEntry[],
  eligibleSequenceNumber?: number | null,
): TranscriptEntry | null {
  // Explicit server suppression: never fall back to the transcript's latest row.
  if (eligibleSequenceNumber === null) return null;
  if (typeof eligibleSequenceNumber === "number") {
    return (
      messages.find(
        (message) =>
          message.sequenceNumber === eligibleSequenceNumber &&
          message.speakerType === "interviewer",
      ) ?? null
    );
  }
  const latest = messages[messages.length - 1];
  if (!latest || latest.speakerType !== "interviewer") return null;
  return latest;
}

/**
 * The stored opening question a reload may need to speak.
 *
 * The opening turn is persisted before its deferred Fish audio starts, and the
 * response naming that audio can be lost. On reload the transcript already
 * contains the primary question, so the room would otherwise render the first
 * question silently.
 *
 * Only the transcript tail qualifies. Once a candidate answer (or any newer
 * reply) follows, the room has moved past the opening, and replaying it would
 * speak a question the candidate already heard.
 */
export function storedOpeningQuestion(
  messages: readonly TranscriptEntry[],
): TranscriptEntry | null {
  const opening = messages.find(
    (message) =>
      message.speakerType === "interviewer" &&
      message.messageKind === "primary_question",
  );
  if (!opening) return null;
  return messages[messages.length - 1] === opening ? opening : null;
}

/**
 * The sequence a reload should stream for a stored opening.
 *
 * The opening response names the eligible row once the server supports it. A
 * legacy response omits the field (null), so the stored primary question is the
 * only safe target. A named row that is not the stored opening is ignored
 * rather than speaking a different reply.
 */
export function storedOpeningAudioSequence(
  messages: readonly TranscriptEntry[],
  serverSequence?: number | null,
): number | null {
  const opening = storedOpeningQuestion(messages);
  if (!opening) return null;
  if (typeof serverSequence === "number") {
    const named = deferredInterviewerForAudio(messages, serverSequence);
    return named?.sequenceNumber === opening.sequenceNumber
      ? opening.sequenceNumber
      : null;
  }
  return opening.sequenceNumber;
}

/** Session-scoped marker: this tab already started a persisted reply's audio. */
const INTERVIEWER_AUDIO_PLAYED_PREFIX = "aimis:interviewer-audio-played:";

export interface InterviewerAudioStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserInterviewerAudioStorage(): InterviewerAudioStorage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.sessionStorage;
  } catch {
    // Storage can be blocked (privacy modes); recovery still works in-memory.
    return undefined;
  }
}

export function interviewerAudioPlayedKey(
  token: string,
  sequenceNumber: number,
): string {
  return `${INTERVIEWER_AUDIO_PLAYED_PREFIX}${token}:${sequenceNumber}`;
}

function hasInterviewerAudioPlayed(
  token: string,
  sequenceNumber: number,
  storage: InterviewerAudioStorage | undefined = browserInterviewerAudioStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(interviewerAudioPlayedKey(token, sequenceNumber)) === "1";
  } catch {
    // Blocked storage must not silently suppress the opening recovery.
    return false;
  }
}

export function markInterviewerAudioPlayed(
  token: string,
  sequenceNumber: number,
  storage: InterviewerAudioStorage | undefined = browserInterviewerAudioStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(interviewerAudioPlayedKey(token, sequenceNumber), "1");
  } catch {
    // Quota/private mode: the in-memory request guard still prevents a loop.
  }
}

/**
 * The stored opening a failed opening POST may still speak.
 *
 * A rejected POST (network failure) is the same outcome as a non-OK response:
 * the transcript GET already proved Q1 is stored, so leaving it silent strands
 * the candidate. The reply only owns the room when it still belongs to the same
 * mount, no turn applied while it was pending, and the candidate has not ended
 * the interview. Those are the successful branch's post-await guards; applying
 * them here stops an End click (or an advanced room) from triggering new TTS.
 */
export function storedOpeningFallbackSequence(input: {
  openingFailed: boolean;
  storedOpeningSequence: number | null;
  active: boolean;
  ended: boolean;
  mounted: boolean;
  appliedTurns: number;
  loadGeneration: number;
}): number | null {
  if (!input.openingFailed || input.storedOpeningSequence === null) return null;
  return loadedTranscriptStillApplies(input) ? input.storedOpeningSequence : null;
}

/**
 * The stored opening that still needs audio after a reload. A previously
 * started opening is not replayed: sessionStorage survives a reload in the same
 * tab, so a candidate who already heard Q1 does not hear it again.
 */
export function storedOpeningNeedingAudio(
  messages: readonly TranscriptEntry[],
  token: string,
  storage: InterviewerAudioStorage | undefined = browserInterviewerAudioStorage(),
): TranscriptEntry | null {
  const opening = storedOpeningQuestion(messages);
  if (!opening) return null;
  return hasInterviewerAudioPlayed(token, opening.sequenceNumber, storage)
    ? null
    : opening;
}

/** One reservation in the capture-order POST chain. */
export type CapturePostGate = {
  wait: () => Promise<void>;
  release: () => void;
};

/**
 * One drain's expandable position in the POST chain. Every terminal answer the
 * drain delivers is placed inside it, in answer order, while work reserved after
 * the group waits for the whole group. That keeps a typed answer (or a newer
 * microphone session) that arrives mid-drain from overtaking a later answer the
 * same drain is still delivering.
 */
export type CapturePostGateGroup = {
  /** Reserve the next answer's gate inside this drain, in answer order. */
  place: () => CapturePostGate;
  /** No more answers will be placed. Work reserved after the group starts waits
   *  for every placed answer (or proceeds immediately when none were placed). */
  close: () => void;
};

/** Serializes POSTs in reservation order. A reservation waits for the previous
 *  one's whole chain, including its response/apply step. */
export function createCapturePostGateQueue() {
  let previous: Promise<void> = Promise.resolve();
  return {
    reserve(): CapturePostGate {
      const wait = previous;
      let release!: () => void;
      const current = new Promise<void>((resolve) => { release = resolve; });
      previous = Promise.all([wait, current]).then(() => {});
      return { wait: () => wait, release };
    },
    /**
     * Reserve one expandable position for a drain. The group takes its place in
     * the FIFO now, but each answer is placed later when its transcript arrives.
     * Later reservations wait for the group's last answer, not just its first.
     */
    reserveGroup(): CapturePostGateGroup {
      const predecessor = previous;
      let tail = predecessor;
      let open = 0;
      let closed = false;
      let released = false;
      let releaseGroup!: () => void;
      const groupDone = new Promise<void>((resolve) => { releaseGroup = resolve; });
      // Anything reserved after this point is behind every answer of the group
      // AND behind the predecessor chain. A drain that places no answer (or
      // releases an unused slot) can close immediately; that must not let later
      // work, such as a typed answer, overtake a POST that was already in
      // flight when the group started.
      const done = Promise.all([predecessor, groupDone]).then(() => {});
      previous = done;
      const releaseWhenDone = () => {
        if (!closed || open > 0 || released) return;
        released = true;
        releaseGroup();
      };
      return {
        place(): CapturePostGate {
          const wait = tail;
          let release!: () => void;
          const current = new Promise<void>((resolve) => { release = resolve; });
          tail = Promise.all([wait, current]).then(() => {});
          open += 1;
          let placedReleased = false;
          return {
            wait: () => wait,
            release: () => {
              if (placedReleased) return;
              placedReleased = true;
              open -= 1;
              release();
              releaseWhenDone();
            },
          };
        },
        close(): void {
          closed = true;
          releaseWhenDone();
        },
      };
    },
  };
}

export type TerminalAnswerState =
  | "open"
  | "claimed"
  | "merging"
  | "posted"
  | "settled";

export type TerminalAnswerSlot = {
  generation: number;
  /** Legacy capture-order slot for the pure slot tests. Production issues turn
   *  sequences at POST time so apply order matches dispatch order. */
  sequence: number;
  gate: CapturePostGate;
  state: TerminalAnswerState;
  /** Text fragments merged before the single terminal POST is dispatched. */
  texts: string[];
  /** The generation's finalizer has stopped admitting new transcripts. */
  closed: boolean;
  /** A decisive boundary closed this answer. Later transcripts are the next
   *  answer and must not merge into this still-unposted text. */
  answerClosed: boolean;
};

export type TerminalAnswerDisposition = "owner" | "merged" | "ignored";

/**
 * Capture-order slots for a bridge's terminal answer. A mic-off drain reserves
 * its slot when the drain starts, before the provider's final transcript can
 * arrive. Two bridges can then finalize out of order (A's transcript after
 * B's) while A still owns the earlier gate position and B's POST waits behind
 * it. An unclaimed slot is abandoned when the bridge closes so a silent capture
 * cannot block later answers.
 *
 * A slot authorizes at most one POST. A later nonempty transcript for the same
 * answer is merged into the pending text while the slot is claimed, or ignored
 * once the POST has been dispatched, so the provider's split finals cannot
 * create a hidden second server answer. A decisive final closes the answer: a
 * later completed answer gets its own ordered slot instead of being merged into
 * text that has not been posted yet. The settled record is retained until the
 * generation's finalizer closes it: a final that arrives after the POST
 * resolved still finds the same slot (and is ignored) instead of reserving a
 * new one and sending a second answer.
 */
export function createTerminalAnswerSlots(options: {
  /** Pure slot tests reserve a capture-order token; production orders by gate
   *  position and issues turn sequences at POST time. */
  issueSequence?: () => number;
  reserveGate: (generation: number) => CapturePostGate;
}) {
  // One ordered list per microphone generation: a drain can deliver more than
  // one completed answer, and each decisive boundary starts a new slot.
  const slots = new Map<number, TerminalAnswerSlot[]>();
  function listFor(generation: number): TerminalAnswerSlot[] {
    let list = slots.get(generation);
    if (!list) {
      list = [];
      slots.set(generation, list);
    }
    return list;
  }
  function currentSlot(generation: number): TerminalAnswerSlot | undefined {
    const list = slots.get(generation);
    return list?.[list.length - 1];
  }
  function removeSlot(slot: TerminalAnswerSlot): void {
    const list = slots.get(slot.generation);
    if (!list) return;
    const index = list.indexOf(slot);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) slots.delete(slot.generation);
  }
  function createSlot(generation: number, state: TerminalAnswerState): TerminalAnswerSlot {
    const slot: TerminalAnswerSlot = {
      generation,
      sequence: options.issueSequence?.() ?? 0,
      gate: options.reserveGate(generation),
      state,
      texts: [],
      closed: false,
      answerClosed: false,
    };
    listFor(generation).push(slot);
    return slot;
  }
  function reserve(generation: number): TerminalAnswerSlot {
    // Keep returning the active answer's record, including a settled one, until
    // its decisive boundary (or the generation's finalizer) closes it. Late
    // finals must not create a new slot, but a later answer may.
    const existing = currentSlot(generation);
    if (existing && !existing.answerClosed) return existing;
    return createSlot(generation, "open");
  }
  function complete(slot: TerminalAnswerSlot, apply: () => void): boolean {
    if (slot.state === "settled") return false;
    slot.state = "settled";
    // Apply before releasing the gate: the next terminal answer may only post
    // after this one's result has reached the turn-order queue. Release in a
    // finally so a throwing consumer cannot strand every later answer.
    try {
      apply();
    } finally {
      slot.gate.release();
      // Retain the settled record while the bridge may still deliver finals;
      // the finalizer deletes it. If the finalizer already ran, drop it now.
      if (slot.closed) removeSlot(slot);
    }
    return true;
  }
  return {
    reserve,
    claim(generation: number): TerminalAnswerSlot {
      const slot = reserve(generation);
      if (slot.state === "open") slot.state = "claimed";
      return slot;
    },
    /**
     * A decisive final closed the current answer. It stays retained for any
     * duplicate transcript, but the next nonempty transcript is a new answer
     * with its own ordered slot and POST.
     */
    closeAnswer(generation: number): void {
      const slot = currentSlot(generation);
      if (slot) slot.answerClosed = true;
    },
    /** Offer a terminal transcript to its answer's single slot. */
    offerText(slot: TerminalAnswerSlot, text: string): TerminalAnswerDisposition {
      if (slot.state === "posted" || slot.state === "settled") return "ignored";
      if (slot.texts.length === 0) {
        slot.texts.push(text);
        return "owner";
      }
      // Deduplicate exact provider repeats while joining split final segments.
      if (!slot.texts.includes(text)) slot.texts.push(text);
      slot.state = "merging";
      return "merged";
    },
    /** Claim the single POST for this slot and return the final merged text. */
    beginPost(slot: TerminalAnswerSlot): string {
      slot.state = "posted";
      return slot.texts.join(" ");
    },
    complete,
    abandon(generation: number, apply?: (slot: TerminalAnswerSlot) => void): boolean {
      const list = slots.get(generation);
      if (!list) return false;
      const settle = apply ?? (() => undefined);
      let completedOpen = false;
      // The finalizer has stopped admitting transcripts for every answer this
      // generation drained. Settle each unclaimed slot so a silent capture
      // cannot block later answers, in sequence order.
      for (const slot of [...list]) {
        slot.closed = true;
        if (slot.state === "settled") {
          removeSlot(slot);
          continue;
        }
        if (slot.state !== "open") {
          // A claimed/merging/posted slot owns its POST (or has already posted).
          // Keep it until complete() so a final still in flight merges instead
          // of reserving a second slot for the same answer.
          continue;
        }
        if (complete(slot, () => settle(slot))) completedOpen = true;
      }
      return completedOpen;
    },
  };
}

/** Caption ownership must be rechecked when a live answer fails: the event may
 *  have owned the UI when it arrived, but a newer microphone generation may own
 *  the caption by the time the failed POST settles. */
export function liveAnswerFailureOwnsCaption(input: {
  generation: number;
  currentGeneration: number;
  serverEnding: boolean;
}): boolean {
  return liveBridgeEventOwnsUi({
    current: input.generation === input.currentGeneration,
    serverEnding: input.serverEnding,
  });
}

export interface SpeakingReporter {
  /** The interviewer's audio actually started. */
  speak: () => void;
  /** Playback ended, failed, or was interrupted. */
  silence: () => void;
  /** The bridge is closing: stop reporting to that stream without changing the
   *  playback state, so a later stream can still be told the interviewer is
   *  speaking. Pass the finalized bridge's saved id; an explicit null detaches
   *  nothing even if a newer bridge is already current. */
  detach: (streamId?: string | null) => void;
  /** Send the current playback state to a bridge that just became ready. */
  sync: () => void;
  /** Forget the last reported state for the next bridge session. */
  reset: () => void;
}

/** How long one advisory PUT may hold up later reports for the same stream. */
export const SPEAKING_REPORT_TIMEOUT_MS = 2_000;

/**
 * Reports the interviewer playback state to the ASR bridge so the server only
 * runs early barge-in decisions while the interviewer is speaking. Deduplicated
 * and serialized per stream: a delayed `true` cannot overwrite a later `false`,
 * but a stalled request for one stream can never block a replacement stream's
 * report. Each request has a bounded lifetime.
 *
 * A request that outlives its timeout is aborted locally, but the server may
 * still process it after a newer state has been sent. Every enqueued state
 * therefore carries a per-stream sequence number (starting at 1) so the server
 * can discard any report older than the newest one it accepted. Playback
 * started while no bridge exists is replayed by `sync()` when the next stream
 * becomes ready.
 */
export function createSpeakingReporter({
  token,
  getStreamId,
  fetchImpl = fetch,
  timeoutMs = SPEAKING_REPORT_TIMEOUT_MS,
}: {
  token: string;
  getStreamId: () => string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): SpeakingReporter {
  // Last state enqueued per stream (dedupe), that stream's monotonic speaking
  // sequence, and the current playback state even while no stream is attached.
  let desired: boolean | null = null;
  const streams = new Map<
    string,
    {
      last: boolean | null;
      sequence: number;
      queue: Array<{ speaking: boolean; sequence: number }>;
      pumping: boolean;
    }
  >();

  const sendOne = async (
    streamId: string,
    report: { speaking: boolean; sequence: number },
  ) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    const request = (async () => {
      try {
        await fetchImpl(
          `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream`,
          {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              streamId,
              speaking: report.speaking,
              sequence: report.sequence,
            }),
            signal: controller.signal,
          },
        );
      } catch {
        // Reporting is advisory; never let it break playback.
      }
    })();
    try {
      await Promise.race([request, timedOut]);
    } finally {
      if (timer) clearTimeout(timer);
      // Bound the advisory request's lifetime; a fetch that ignores abort is
      // still abandoned so the stream's next report can proceed. The next
      // report's greater sequence lets the server ignore this one if it lands
      // late.
      controller.abort();
    }
  };

  const pump = (
    streamId: string,
    state: { queue: Array<{ speaking: boolean; sequence: number }>; pumping: boolean },
  ) => {
    if (state.pumping) return;
    state.pumping = true;
    // The first fetch starts synchronously; each later send waits only for the
    // previous request on this same stream, preserving wire order there while
    // another stream's reports continue independently.
    void (async () => {
      try {
        while (state.queue.length > 0) {
          await sendOne(streamId, state.queue.shift()!);
        }
      } finally {
        state.pumping = false;
        if (state.queue.length > 0) pump(streamId, state);
      }
    })();
  };

  const enqueue = (streamId: string, speaking: boolean) => {
    let state = streams.get(streamId);
    if (!state) {
      state = { last: null, sequence: 0, queue: [], pumping: false };
      streams.set(streamId, state);
    }
    if (state.last === speaking) return;
    state.last = speaking;
    // Sequence numbers are per stream and advance for every state that is
    // actually enqueued (deduplicated repeats do not). A state queued after a
    // timed-out send therefore always carries a greater sequence than it.
    state.sequence += 1;
    state.queue.push({ speaking, sequence: state.sequence });
    pump(streamId, state);
  };
  const send = (speaking: boolean) => {
    desired = speaking;
    const streamId = getStreamId();
    // No open bridge: remember the state for when the next stream attaches.
    if (!streamId) return;
    enqueue(streamId, speaking);
  };
  return {
    speak: () => send(true),
    silence: () => send(false),
    detach: (streamId = getStreamId()) => {
      // Tell the closing stream to stop making early decisions, but keep
      // `desired` so `sync()` can restore the true playback state on reconnect.
      if (streamId) enqueue(streamId, false);
    },
    sync: () => {
      if (desired !== null) send(desired);
    },
    reset: () => {
      streams.clear();
      desired = null;
    },
  };
}

/**
 * Live interview room adapter for the composed (custom-provider) runtime: two
 * participant panels with AI states and a chronological transcript in an
 * independently openable overlay. All turns go through the token-scoped API;
 * the camera is never an AI input. Continuous speech recognition runs only
 * while the candidate has explicitly turned the microphone on; typed answers
 * remain available alongside it.
 */
export function useComposedInterview({
  token,
  interview,
}: {
  token: string;
  interview: InvitationView;
}): VoiceRoomShellProps {
  const [messages, setMessages] = useState<TranscriptEntry[]>([]);
  // Authoritative transcript for async retry bookkeeping; the render closure
  // used by an in-flight request may be older than the last applied turn.
  const messagesRef = useRef<TranscriptEntry[]>(messages);
  const [draft, setDraft] = useState("");
  // Live ASR draft shown immediately while the final turn is still being
  // persisted and answered. It is never a persisted message on its own.
  const [liveCaption, setLiveCaption] = useState("");
  const [state, setState] = useState<"listening" | "thinking" | "speaking">("listening");
  const {
    unlock: unlockAudio,
    playPcmStream,
    duck: duckStreamingAudio,
    restore: restoreStreamingAudio,
    stop: stopStreamingAudio,
  } = useStreamingAudio();
  const [overlayOpen, setOverlayOpen] = useState(false);
  // The microphone starts off unless the candidate chose otherwise in the
  // waiting room; the ref stays authoritative for mute clicks made while
  // getUserMedia is pending.
  const [muted, setMuted] = useState(true);
  const mutedRef = useRef(muted);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/config`)
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json().catch(() => null)) as { mode?: string } | null;
        return body?.mode === "stream" || body?.mode === "batch" ? body.mode : null;
      })
      .then((mode) => {
        if (active) asrModeRef.current = mode;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [token]);

  const [ended, setEnded] = useState(false);
  // A ref keeps the room-lifetime guard reliable inside in-flight async work,
  // whose closure would otherwise keep the pre-end value of `ended`.
  const endedRef = useRef(ended);
  // A server endCall releases capture immediately but keeps `ended` false until
  // the closing reply finishes. This flag stops any later queued turn from
  // interrupting that reply while the room waits.
  const serverEndingRef = useRef(false);
  // Independent of `endedRef`: a mic restart or end click closes the room while
  // the component stays mounted, but an unmounted room must never apply a late
  // reply and start audio playback after the candidate has navigated away.
  const roomMountedRef = useRef(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Waiting-room microphone choice, consumed by the next acquisition.
  const micIdRef = useRef<string | null>(null);
  // ASR mode prefetched on mount so the mic click can call getUserMedia
  // synchronously; mobile Safari drops the user gesture across awaits.
  const asrModeRef = useRef<"stream" | "batch" | null>(null);
  // True while a getUserMedia request is in flight (ignores duplicate activation).
  const acquisitionPendingRef = useRef(false);
  // Generation identity: bumping it cancels a pending acquisition and any
  // in-flight transcription/turn submission from the previous mic session.
  const recordingGenerationRef = useRef(0);
  // The recorder whose onstop must NOT flush a final window (end/unmount).
  const cancelledRecorderRef = useRef<MediaRecorder | null>(null);
  // A transcription may only replace the draft it started from.
  const draftRevisionRef = useRef(0);
  // Monotonic applied-turn counter: a slow initial transcript load may not
  // overwrite messages once a turn has been applied.
  const appliedTurnsRef = useRef(0);
  // The opening turn is requested at most once per room mount.
  const openingRequestedRef = useRef(false);
  // Stable per-answer idempotency key for the TYPED draft. Spoken answers each
  // get their own key (see newVoiceKey) so two identical transcripts are not
  // mistaken for a retry of one another.
  const pendingKeyRef = useRef<{
    text: string;
    key: string;
    /** Assessment unit captured with the first attempt, replayed on retry. */
    unitId: string | null;
  } | null>(null);
  // Each live answer that failed to reach the server is kept with its own key
  // so a second failure cannot hide or overwrite the first one's retry.
  const [liveRetries, setLiveRetries] = useState<LiveRetry[]>([]);
  // Playback callbacks are token-guarded so an older reply cannot change the
  // state of a newer one.
  const playbackTokenRef = useRef(0);
  // Unary (non-streamed) interviewer audio. The streamed Fish path is owned by
  // useStreamingAudio; this ref lets barge-in stop either one.
  const interviewerAudioRef = useRef<HTMLAudioElement | null>(null);
  // Server-driven barge-in: partials duck briefly, the server's `yield` cuts
  // the interviewer off. One controller lives for the whole room.
  const bargeIn = useMemo(() => createBargeInController(), []);
  // Playback state is reported to the ASR bridge so the server only runs early
  // barge-in decisions while the interviewer is actually speaking.
  const speakingReporter = useMemo(
    () => createSpeakingReporter({
      token,
      getStreamId: () => streamIdRef.current,
    }),
    [token],
  );
  // Duck both voice paths: the streamed PCM master gain and the unary element.
  const duckInterviewer = useCallback(() => {
    duckStreamingAudio();
    if (interviewerAudioRef.current) interviewerAudioRef.current.volume = 0.2;
  }, [duckStreamingAudio]);
  const restoreInterviewer = useCallback(() => {
    restoreStreamingAudio();
    if (interviewerAudioRef.current) interviewerAudioRef.current.volume = 1;
  }, [restoreStreamingAudio]);
  // The batch recorder is stopped/restarted at each window boundary so every
  // submitted window is a complete, independently decodable recording.
  const batchLoopRef = useRef<{ stop: (finalFlush: boolean) => void } | null>(null);
  // Streaming ASR bridge state (Gemini Live transcription relay).
  const streamModeRef = useRef(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const streamIdRef = useRef<string | null>(null);
  // A typed answer owns the "thinking" lock until its own request settles;
  // a voice reply must not unlock the form early. The rendered flag keeps the
  // form disabled while playback moves the room indicator to "speaking".
  const typedRequestPendingRef = useRef(false);
  const [typedPending, setTypedPending] = useState(false);
  // Request identity for the TTS stream currently playing. Aborted by
  // barge-in/teardown so a stalled header wait cannot outlive the reply.
  const ttsAbortRef = useRef<AbortController | null>(null);
  // A bridge whose mic session is draining after mic-off may still deliver the
  // provider's terminal transcript after a new capture generation has started.
  // Counted because more than one finalizer can overlap for the same bridge.
  const drainingGenerationsRef = useRef<Map<number, number>>(new Map());
  // Results are applied in capture order, never in response order. The queue's
  // consumer starts at the first issued sequence (1), not at 0.
  const applyTurnResultRef = useRef<(body: TurnBody) => boolean>(() => true);
  const turnOrderRef = useRef(createTurnOrderQueue<TurnResult<TurnBody>>((next) => {
    if (!next?.body || endedRef.current || serverEndingRef.current || !roomMountedRef.current) {
      return;
    }
    // A null generation marks room-lifetime state (typed, retried or already
    // submitted), which must survive mic changes; pre-POST captures do not.
    if (next.generation !== null && next.generation !== recordingGenerationRef.current) return;
    applyTurnResultRef.current(next.body);
    // A typed request keeps the form locked until its own response arrives,
    // and a closing server endCall must stay "speaking" until its reply ends.
    if (!typedRequestPendingRef.current && !serverEndingRef.current && !endedRef.current) {
      setState("listening");
    }
  }));
  // Turn POSTs are issued in capture order: a later window may transcribe
  // first, but its answer belongs to a later question and must not reach the
  // server before the earlier answer.
  const turnPostQueueRef = useRef(createCapturePostGateQueue());
  // One expandable POST position per draining generation. Every terminal answer
  // the drain delivers takes its place here before work reserved after the drain
  // started, so a later typed or newer-session answer cannot overtake an answer
  // the same drain is still delivering.
  const drainGateGroupsRef = useRef<Map<number, CapturePostGateGroup>>(new Map());
  // Terminal answers reserve their slot when a bridge starts draining, so two
  // bridges finalizing out of order still post in capture/mic-generation order.
  // turn-order sequences are issued at POST time in submitLiveTranscript, so
  // the slot's sequence field is not used for ordering in production.
  const terminalAnswerSlots = useMemo(
    () => createTerminalAnswerSlots({
      reserveGate: (generation) =>
        drainGateGroupsRef.current.get(generation)?.place() ??
        turnPostQueueRef.current.reserve(),
    }),
    [],
  );
  // Reconnects emit a new stream id; queued PCM posts must be retargeted to it.
  const bridgeRetargetRef = useRef<((streamId: string) => void) | null>(null);
  // Last live-bridge failure, reported when the configured bridge cannot start.
  const bridgeErrorRef = useRef<string | null>(null);
  // A bridge still waiting for its "ready" ack. streamModeRef flips only on
  // that ack, so mic-off must cancel this pending bridge explicitly.
  const pendingBridgeRef = useRef<{ es: EventSource; cancel: () => void } | null>(null);
  // The bridge whose DELETE is finalizing. Its expected server-close error must
  // not be reported as an unexpected connection loss.
  const finalizingBridgeRef = useRef<EventSource | null>(null);
  // A mic restart must not let a newer answer POST before the draining bridge
  // has had its chance to submit the terminal transcript captured before
  // mic-off. New live captures wait for this barrier; the draining transcript
  // itself does not.
  const bridgeDrainRef = useRef<Promise<void> | null>(null);
  // Every live relay remains cancellable until its uploader settles. A mic
  // restart replaces streamRef, so teardown cannot rely on the current stream
  // alone to stop an older draining relay's queued PCM posts.
  const relayCancelsRef = useRef<Set<() => void>>(new Set());

  /** Releases a track; an already-ended track is a no-op. */
  const stopCaptureTrack = useCallback((track: MediaStreamTrack) => {
    if (track.readyState !== "ended") track.stop();
  }, []);

  /** Stops every interviewer voice path and invalidates older playbacks. */
  const stopInterviewerPlayback = useCallback(() => {
    playbackTokenRef.current += 1;
    // A TTS request that has not delivered its headers yet must not keep a
    // closing reply pending; abort it alongside the playback it would start.
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    stopStreamingAudio();
    speakingReporter.silence();
    const interviewerAudio = interviewerAudioRef.current;
    if (interviewerAudio) {
      interviewerAudio.onended = null;
      interviewerAudio.onerror = null;
      interviewerAudio.pause();
      interviewerAudioRef.current = null;
    }
  }, [speakingReporter, stopStreamingAudio]);

  /** Stops capture and invalidates every pending result. Used on end/unmount
   *  so no microphone audio can outlive the room or post a late turn. */
  const releaseCapture = useCallback((cancelled: boolean) => {
    // Mic/bridge teardown drops any pending duck restore and returns the
    // interviewer to normal gain; playback state is no longer reportable.
    bargeIn.reset({ duck: duckInterviewer, restore: restoreInterviewer });
    speakingReporter.silence();
    speakingReporter.reset();
    // End/unmount discards pending audio and prevents a batch-window restart.
    batchLoopRef.current?.stop(false);
    cancelledRecorderRef.current = cancelled ? recorderRef.current : null;
    // Bump BEFORE stopping, for a recorder that has no onstop installed yet.
    recordingGenerationRef.current += 1;
    // Cancelled captures still settle their ordered slots as no-ops, so the
    // queue keeps advancing without applying their transcript.
    bridgeRetargetRef.current = null;
    // A bridge still waiting for "ready" has not flipped streamModeRef yet.
    // Cancel it explicitly so its EventSource and 12s handshake timer cannot
    // outlive mic-off, end or unmount. Deliberate cancellation is silent.
    pendingBridgeRef.current?.cancel();
    pendingBridgeRef.current = null;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state === "recording") {
      try {
        recorder.stop();
      } catch {
        // start() threw after allocating the recorder: tracks are released below.
      }
    }
    const stream = streamRef.current;
    // End/unmount discard pending PCM from EVERY live relay, including bridges
    // that are still draining after an earlier mic-off. A newer streamRef must
    // not hide an older relay's queued windows. Each cancel aborts its active
    // upload and invalidates its queue; mic-off uses the graceful drain path.
    for (const cancelRelay of [...relayCancelsRef.current]) {
      cancelRelay();
    }
    relayCancelsRef.current.clear();
    // Ask the server to finalize before closing SSE; the provider's last
    // transcript may still be in flight. End/unmount use immediate teardown
    // rather than the mic-off grace wait.
    if (streamModeRef.current) {
      const id = streamIdRef.current;
      if (id) {
        void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
      }
    }
    // Close whatever EventSource remains, regardless of streamModeRef: an
    // unterminated opening handshake must not survive teardown either.
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    finalizingBridgeRef.current = null;
    streamModeRef.current = false;
    streamIdRef.current = null;
    stream?.getTracks().forEach((track) => stopCaptureTrack(track));
    if (streamRef.current === stream) streamRef.current = null;
  }, [bargeIn, duckInterviewer, restoreInterviewer, speakingReporter, stopCaptureTrack, token]);

  /** Full teardown (capture + playback) for user End and unmount. */
  const releaseRecording = useCallback((cancelled: boolean) => {
    stopInterviewerPlayback();
    releaseCapture(cancelled);
  }, [releaseCapture, stopInterviewerPlayback]);

  // End and unmount both cancel capture: a recording must never post a turn
  // after the interview has ended or the component has gone away.
  useEffect(() => {
    endedRef.current = ended;
    if (!ended) return;
    releaseRecording(true);
  }, [ended, releaseRecording]);

  useEffect(() => {
    roomMountedRef.current = true;
    return () => {
      roomMountedRef.current = false;
      releaseRecording(true);
    };
  }, [releaseRecording]);

  useEffect(() => {
    let active = true;
    const loadGeneration = appliedTurnsRef.current;
    const load = async () => {
      try {
        const response = await fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`, { cache: "no-store" });
        if (!response.ok || !active || appliedTurnsRef.current !== loadGeneration) return;
        const data = (await response.json()) as { messages: TranscriptEntry[] };
        // Decoding the body is another await: a typed or voice turn may have
        // applied while it was pending. Recheck immediately before replacing
        // both the rendered and ref copies so this load cannot overwrite it.
        if (!loadedTranscriptStillApplies({
          active,
          ended: endedRef.current,
          mounted: roomMountedRef.current,
          appliedTurns: appliedTurnsRef.current,
          loadGeneration,
        })) {
          return;
        }
        messagesRef.current = data.messages;
        setMessages(data.messages);

        // The interviewer speaks first. The opening turn is generated by the
        // server (idempotently) when the transcript is still empty, so the
        // candidate never has to type or speak first.
        //
        // A reload can also land after the opening question was persisted but
        // before its deferred Fish audio started: the opening response naming
        // that audio was lost. The stored question is already in the transcript,
        // so recover its audio instead of rendering Q1 silently.
        const storedOpening = storedOpeningNeedingAudio(data.messages, token);
        const storedOpeningSequence = storedOpening?.sequenceNumber ?? null;
        if (
          (data.messages.length === 0 || storedOpeningSequence !== null) &&
          !openingRequestedRef.current &&
          !endedRef.current
        ) {
          openingRequestedRef.current = true;
          // A rejected POST must take the same recovery path as a non-OK
          // response: the stored Q1 is still visible and needs its audio.
          let opening: Response | null = null;
          try {
            opening = await fetch(
              `/api/v1/interviews/invitations/${encodeURIComponent(token)}/opening`,
              { method: "POST" },
            );
          } catch {
            opening = null;
          }
          if (!active) return;
          if (opening?.ok && appliedTurnsRef.current === loadGeneration) {
            const body = (await opening.json().catch(() => null)) as TurnBody | null;
            // The same guard after decoding: navigation, End or an applied
            // turn during the body read owns the room, not this opening reply.
            if (body && loadedTranscriptStillApplies({
              active,
              ended: endedRef.current,
              mounted: roomMountedRef.current,
              appliedTurns: appliedTurnsRef.current,
              loadGeneration,
            })) {
              if (storedOpeningSequence !== null) {
                // The idempotent opening reply repeats the stored transcript and
                // (on current servers) names the stored opening row. Keep the
                // fresher transcript but only start the deferred audio.
                const recovered = body.messages ?? data.messages;
                messagesRef.current = recovered;
                setMessages(recovered);
                const sequence = storedOpeningAudioSequence(
                  recovered,
                  body.deferredInterviewerSequenceNumber,
                );
                if (sequence !== null) {
                  void playInterviewerAudio(sequence);
                }
              } else {
                applyTurnResult(body);
              }
            }
          } else if (opening === null || !opening.ok) {
            // The opening request failed (rejected or non-OK), but its question
            // may already be stored and visible. Stream that persisted row only
            // while this reply still owns the room, so End or an advanced room
            // during the pending POST cannot start new TTS. A rejected POST
            // must recover exactly like an HTTP error.
            const fallbackSequence = storedOpeningFallbackSequence({
              openingFailed: true,
              storedOpeningSequence,
              active,
              ended: endedRef.current,
              mounted: roomMountedRef.current,
              appliedTurns: appliedTurnsRef.current,
              loadGeneration,
            });
            if (fallbackSequence !== null) {
              void playInterviewerAudio(fallbackSequence);
            } else if (storedOpeningSequence === null) {
              const body = opening
                ? ((await opening.json().catch(() => null)) as {
                    error?: { message?: string };
                  } | null)
                : null;
              // Reading the error body is another async boundary. A typed turn
              // may have completed, or the candidate may have ended the room,
              // while it was pending; the obsolete opening error must not cover
              // the newer question. A rejected POST has no body, but the
              // candidate still needs the startup guidance.
              if (
                loadedTranscriptStillApplies({
                  active,
                  ended: endedRef.current,
                  mounted: roomMountedRef.current,
                  appliedTurns: appliedTurnsRef.current,
                  loadGeneration,
                })
              ) {
                setError(
                  body?.error?.message ??
                    "The interviewer could not start. Type your answer to begin.",
                );
              }
            }
          }
        }
      } catch {
        // The next turn will retry; the room remains usable.
      }
    };
    void load();
    return () => { active = false; };
    // applyTurnResult is stable for this one-shot load; the opening path is
    // guarded by openingRequestedRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  /** Retains one key per typed answer so retries deduplicate server-side, and
   *  the assessment unit captured when the answer is actually dispatched so a
   *  retry cannot attach to a newer question. Callers must invoke this only
   *  after the drain/POST gate: a queued typed answer must bind the question
   *  that is open when its POST goes out, not the one open when it was typed. */
  function idempotencyFor(contentText: string): TypedAnswerKey {
    const typedKey = typedAnswerKeyForDispatch({
      contentText,
      pending: pendingKeyRef.current,
      unitId: latestUnitId(messagesRef.current),
    });
    pendingKeyRef.current = {
      text: typedKey.text,
      key: typedKey.key,
      unitId: typedKey.unitId,
    };
    return typedKey;
  }

  /** Every spoken answer gets its own key. Only an explicit retry — which
   *  passes its stored key back — reuses it, so two different answers with the
   *  same transcript are still two distinct turns server-side. */
  function newVoiceKey(): string {
    return crypto.randomUUID();
  }

  /** Marks the room closed synchronously so in-flight requests stop applying. */
  function markEnded() {
    endedRef.current = true;
    setEnded(true);
  }

  /** Reserves a place in capture-order POST sequencing. Call wait() before the
   *  turn fetch and release() in finally so a failed or stale answer still lets
   *  later captures through. */
  function capturePostGate() {
    return turnPostQueueRef.current.reserve();
  }

  /**
   * Barge-in: the candidate's voice always wins. Stop the streamed or unary
   * interviewer audio immediately and return the room to listening. The
   * in-flight reply remains in the transcript; only its voice is cut.
   */
  function interruptInterviewer() {
    playbackTokenRef.current += 1;
    ttsAbortRef.current?.abort();
    ttsAbortRef.current = null;
    stopStreamingAudio();
    speakingReporter.silence();
    const audio = interviewerAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.pause();
      interviewerAudioRef.current = null;
    }
    setState((current) => (current === "speaking" ? "listening" : current));
  }

  /** Streams the persisted interviewer message for providers that support it. */
  async function playInterviewerAudio(sequenceNumber: number) {
    interruptInterviewer();
    const playbackToken = ++playbackTokenRef.current;
    const controller = new AbortController();
    ttsAbortRef.current = controller;
    try {
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/tts/stream`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sequenceNumber }),
          signal: controller.signal,
        },
      );
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !response.body || !contentType.startsWith("audio/L16")) return;
      if (
        controller.signal.aborted ||
        endedRef.current ||
        !roomMountedRef.current ||
        playbackToken !== playbackTokenRef.current
      ) {
        return;
      }
      setState("speaking");
      // Report playback once the first PCM chunk is scheduled; the server only
      // ducks/makes early decisions while the interviewer is truly speaking.
      // The token guard keeps a superseded reply from reporting itself active.
      await playPcmStream(response.body, {
        onStart: () => {
          if (playbackToken === playbackTokenRef.current && !endedRef.current) {
            speakingReporter.speak();
            // Only a scheduled chunk counts as heard: a failed fetch must not
            // suppress the reload recovery above.
            markInterviewerAudioPlayed(token, sequenceNumber);
          }
        },
      });
      if (
        !controller.signal.aborted &&
        !endedRef.current &&
        roomMountedRef.current &&
        playbackToken === playbackTokenRef.current
      ) {
        setState("listening");
      }
    } catch {
      // Text remains visible; the voice is a per-turn enhancement. An aborted
      // request is a deliberate barge-in/teardown, not a candidate-facing error.
      // A current-generation playback failure is different: the reply will not
      // finish, so release the "speaking" indicator instead of leaving it stuck.
      if (shouldClearSpeakingAfterPlaybackFailure({
        aborted: controller.signal.aborted,
        ended: endedRef.current,
        mounted: roomMountedRef.current,
        playbackCurrent: playbackToken === playbackTokenRef.current,
      })) {
        setState((current) => (current === "speaking" ? "listening" : current));
      }
    } finally {
      if (ttsAbortRef.current === controller) ttsAbortRef.current = null;
      // Only the current playback may report silence: a superseded reply's
      // finally must not mark a newer reply as stopped.
      if (playbackToken === playbackTokenRef.current) speakingReporter.silence();
    }
  }

  /**
   * A server endCall releases the microphone immediately but lets the closing
   * interviewer reply finish before the ended state replaces the room. A user
   * End never comes through here: it stops playback at once.
   */
  function finishServerEndCallAfter(replyPlayback: Promise<void> | null) {
    const plan = endCallPlan("server");
    if (plan.releaseCapture) {
      releaseCapture(true);
      // Capture is gone even though the closing reply is still speaking.
      mutedRef.current = true;
      setMuted(true);
    }
    const finish = () => {
      if (endedRef.current) return;
      if (!roomMountedRef.current) {
        // Never apply a late ended-state to an unmounted room.
        endedRef.current = true;
        return;
      }
      if (canShowEndedState(plan, true)) markEnded();
    };
    if (!replyPlayback || !plan.waitForReply) {
      finish();
      return;
    }
    // A closing reply is bounded: a TTS request that stalls before headers, or
    // playback that never ends, must not keep the room in its ending state
    // forever. Successful audio still plays to completion; on timeout the
    // request/playback is cancelled and the ending continues.
    void waitForSettlement(replyPlayback, CLOSING_REPLY_TIMEOUT_MS).then((outcome) => {
      if (outcome === "timed-out") stopInterviewerPlayback();
      finish();
    });
  }

  /** Applies a turn result to the transcript, playback and lifecycle.
   *  State transitions belong to the caller that owns the request. */
  function applyTurnResult(body: TurnBody): boolean {
    appliedTurnsRef.current += 1;
    setLiveCaption("");
    messagesRef.current = body.messages ?? [];
    setMessages(body.messages ?? []);
    draftRevisionRef.current += 1;
    // A reply is applied once; the caller clears the key that owns it so a
    // failed typed/voice retry keeps its own independent key.
    // Replace any previous interviewer voice before playing this reply.
    interruptInterviewer();
    const playbackToken = ++playbackTokenRef.current;
    let replyPlayback: Promise<void> | null = null;
    if (body.audioBase64) {
      try {
        // Use the format the synthesis wire actually returned; the fallback
        // keeps older responses (which had no mime field) playing unchanged.
        const mimeType = body.audioMimeType ?? "audio/mpeg";
        const audio = new Audio(`data:${mimeType};base64,${body.audioBase64}`);
        interviewerAudioRef.current = audio;
        let releasePlayback!: () => void;
        replyPlayback = new Promise<void>((resolve) => {
          releasePlayback = resolve;
        });
        // Only this reply's callbacks may change the speaking state; a newer
        // answer or a late-finishing older audio element is ignored (PR #13).
        audio.onended = () => {
          releasePlayback();
          if (playbackTokenRef.current !== playbackToken || endedRef.current) return;
          speakingReporter.silence();
          if (interviewerAudioRef.current === audio) interviewerAudioRef.current = null;
          setState((current) => (current === "speaking" ? "listening" : current));
        };
        audio.onerror = () => {
          if (playbackTokenRef.current === playbackToken) speakingReporter.silence();
          releasePlayback();
        };
        // Autoplay can be rejected asynchronously: stay "listening" until the
        // browser confirms playback actually started (PR #14 voice path).
        void audio.play().then(() => {
          if (playbackTokenRef.current === playbackToken && !endedRef.current) {
            setState("speaking");
            speakingReporter.speak();
          }
        }).catch(() => {
          if (playbackTokenRef.current === playbackToken) speakingReporter.silence();
          releasePlayback();
        });
      } catch {
        // Autoplay blocked — the transcript reply is still visible.
        replyPlayback = null;
      }
    } else {
      // Fish voice is deferred by the turn route so the text can land first.
      // The server names the exact reply eligible for `/tts/stream` (or an
      // explicit null when a closing acknowledgement was superseded by a newer
      // candidate answer), so its decision wins over the transcript shape.
      const interviewer = deferredInterviewerForAudio(
        body.messages ?? [],
        body.deferredInterviewerSequenceNumber,
      );
      if (interviewer) replyPlayback = playInterviewerAudio(interviewer.sequenceNumber);
    }
    if (body.endCall) {
      // Capture stops now; the reply started above is allowed to finish. Later
      // queued turns must not interrupt it while the room is ending.
      serverEndingRef.current = true;
      finishServerEndCallAfter(replyPlayback);
    }
    return true;
  }
  // The ordered queue calls through a ref so it always uses the latest render's
  // apply logic rather than the closure it was first created with. Assigning in
  // an effect (not during render) keeps render pure.
  useEffect(() => {
    applyTurnResultRef.current = applyTurnResult;
  });

  /** Applies turn results in capture order. A slow later reply cannot
   *  overwrite the transcript of an earlier one. Generation-scoped captures
   *  rejected before their POST are skipped; already-submitted results carry a
   *  null generation and survive a mic restart until the room closes. */
  function applyOrderedTurn(sequence: number, result: TurnResult<TurnBody>) {
    // Cancelled/failed slots settle as no-ops but still advance the queue.
    turnOrderRef.current.settle(sequence, result);
  }

  /** Adds a live-answer delivery failure to the retryable state. */
  function keepLiveAnswerForRetry(contentText: string, key: string, generation: number, message: string) {
    setVoiceNotice(message);
    const history = messagesRef.current;
    setLiveRetries((current) => current.some((item) => item.key === key)
      ? current
      : [...current, {
          text: contentText,
          key,
          generation,
          unitId: latestUnitId(history),
          lastSequence: history[history.length - 1]?.sequenceNumber ?? 0,
        }]);
  }

  async function send() {
    const contentText = draft.trim();
    if (
      !contentText ||
      typedRequestPendingRef.current ||
      state === "thinking" ||
      serverEndingRef.current
    ) {
      return;
    }
    unlockAudio();
    setError(null);
    // A typed answer and an uncommitted buffered speech answer for the same
    // question must never both reach the server. The typed submit supersedes
    // the voice answer: drop its text and cancel its quiet-window deadline so
    // it cannot be posted after this turn (or leak into the next question).
    // Already-committed voice answers are untouched: their buffer was consumed
    // when they were submitted, so they cannot be posted a second time.
    const buffered = pendingAnswerRef.current;
    if (buffered.text) {
      // Late provider segments for this dropped answer must not refill the
      // buffer: arm a stream-scoped marker until its decisive final closes the
      // answer. Already-committed voice answers are untouched.
      const supersededMarker = supersededVoiceAnswerMarker({
        bufferedGeneration: buffered.generation,
        bufferedText: buffered.text,
        currentGeneration: recordingGenerationRef.current,
        streamId: streamIdRef.current,
      });
      if (supersededMarker !== null) {
        supersededVoiceAnswerRef.current = supersededMarker;
      }
      pendingAnswerRef.current = EMPTY_PENDING_ANSWER;
      clearPendingAnswerTimer(buffered.generation);
      setLiveCaption("");
    }
    typedRequestPendingRef.current = true;
    setTypedPending(true);
    setState("thinking");
    // Reserve this answer's POST position BEFORE waiting on a draining bridge.
    // A mic-off that starts after this captured answer would otherwise reserve
    // its terminal slot first and POST ahead of it. The turn-order sequence is
    // issued only once this answer owns the POST slot (below), so application
    // order always matches dispatch order instead of reservation order.
    const gate = capturePostGate();
    // A settled slot is guaranteed in finally: a stalled POST must not leave the
    // ordered pipeline (or the "thinking" indicator) waiting forever.
    let result: TurnResult<TurnBody> = submittedTurnResult<TurnBody>(null);
    let sequence: number | null = null;
    try {
      // A typed answer captured after mic-off must wait behind the draining
      // bridge's terminal answer. The terminal answer reserved its slot when the
      // drain started, so this reservation already follows it; waiting here
      // only delays the POST, it cannot reorder it behind a later mic-off.
      const drain = bridgeDrainRef.current;
      if (drain) {
        await drain.catch(() => undefined);
        if (endedRef.current || serverEndingRef.current || !roomMountedRef.current) {
          return;
        }
      }
      // Typed turns share the capture-order queue and POST ordering with voice
      // turns so an earlier pending answer is never evaluated after this one.
      await gate.wait();
      if (endedRef.current || serverEndingRef.current || !roomMountedRef.current) {
        // A preceding voice turn may have ended the room (or the component may
        // have unmounted) while this answer waited for its POST slot.
        return;
      }
      sequence = turnOrderRef.current.issue();
      // Bind the key/unit only once this answer is at the front of the POST
      // queue: a spoken answer ahead of it may have opened a new unit. Retries
      // then replay the unit this first attempt actually dispatched against.
      const typedKey = idempotencyFor(contentText);
      const { response, body } = await withRequestDeadline(
        TURN_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const request = await fetch(
            `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(typedTurnRequestBody(contentText, typedKey)),
              signal,
            },
          );
          return { response: request, body: (await request.json()) as TurnBody };
        },
      );
      if (!response.ok) {
        // The draft and its key are preserved so the candidate can retry the
        // exact same answer (the server deduplicates it).
        setError(body.error?.message ?? "The interviewer could not respond.");
        return;
      }
      draftRevisionRef.current += 1;
      // The typed operation succeeded: its retry key is no longer needed.
      // Route through the capture-order queue so a pending voice answer cannot
      // be overwritten by this later reply (PR #13); applyTurnResult runs as
      // the queue consumer, keeping idempotency and lifecycle handling shared.
      pendingKeyRef.current = null;
      setDraft("");
      result = submittedTurnResult<TurnBody>(body);
    } catch {
      setError("The request could not reach the server.");
    } finally {
      // Every early return also releases the reservation taken above.
      if (sequence !== null) applyOrderedTurn(sequence, result);
      gate.release();
      // Only THIS request releases the typed-form lock; a concurrent voice
      // turn cannot unlock the form while the typed answer is still pending.
      typedRequestPendingRef.current = false;
      setTypedPending(false);
      if (roomMountedRef.current && !serverEndingRef.current && !endedRef.current) {
        // Playback of an earlier reply may still own the "speaking" indicator.
        setState((current) => (current === "thinking" ? "listening" : current));
      }
    }
  }

  /**
   * Continuous transcription: while the microphone is on, audio windows are
   * transcribed by the configured speech-recognition provider and recognised
   * speech becomes a candidate turn. Silence is ignored. A window that
   * resolves after its mic session was cancelled is discarded.
   */
  async function submitWindow(blob: Blob, recorderMime: string) {
    const generation = recordingGenerationRef.current;
    // Reserve a POST slot now (capture order) even though ASR runs concurrently.
    // The turn-order sequence is issued only when this window owns the gate, so
    // application order matches dispatch order, not response order.
    const gate = capturePostGate();
    const isCurrent = () => generation === recordingGenerationRef.current && !endedRef.current;
    // A cancelled window still settles its ordered slot as a no-op. Before its
    // POST the slot is generation-scoped; after the POST only room close may
    // discard it, so it settles as room-lifetime state in finally.
    let result: TurnResult<TurnBody> = capturedTurnResult<TurnBody>(generation, null);
    let sequence: number | null = null;
    let posted = false;
    // Kept outside try so a transport failure can retain the recognized answer
    // and the exact key it was submitted with.
    let contentText: string | null = null;
    let idempotencyKey: string | null = null;
    try {
      const { asr, asrBody } = await withRequestDeadline(
        TURN_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const request = await fetch(
            `/api/v1/interviews/invitations/${encodeURIComponent(token)}/transcribe`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                audioBase64: toBase64(await blob.arrayBuffer()),
                mimeType: (recorderMime || blob.type || "audio/webm").split(";")[0],
              }),
              signal,
            },
          );
          return {
            asr: request,
            asrBody: (await request.json().catch(() => null)) as
              | { text?: string; error?: { message: string } }
              | null,
          };
        },
      );
      if (!isCurrent()) return;
      // A provider failure is not silence: surface it instead of dropping it.
      if (!asr.ok) {
        setVoiceNotice(asrBody?.error?.message ?? "Transcription failed. Check your connection and try again.");
        return;
      }
      if (!asrBody?.text?.trim()) {
        return; // silence is normal between turns
      }
      contentText = asrBody.text.trim();
      // Earlier captures must reach the server first so each answer is stored
      // and evaluated under the question it actually answers.
      await gate.wait();
      if (!isCurrent()) return;
      sequence = turnOrderRef.current.issue();
      idempotencyKey = newVoiceKey();
      posted = true;
      const { response, body } = await withRequestDeadline(
        TURN_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const request = await fetch(
            `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ contentText, idempotencyKey }),
              signal,
            },
          );
          return {
            response: request,
            body: (await request.json().catch(() => null)) as TurnBody | null,
          };
        },
      );
      // This answer was already submitted: a mic restart must not discard its
      // response. Only the room closing may do that.
      if (endedRef.current) return;
      if (!response.ok || !body) {
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          body?.error?.message ?? "The interview could not process that answer.",
        );
        return;
      }
      result = submittedTurnResult<TurnBody>(body);
    } catch {
      if (endedRef.current) return;
      if (contentText && idempotencyKey) {
        // HTTP/transport failure after recognition: retain the answer and its
        // original key so an explicit retry replays a possibly-saved turn.
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          "The answer could not be sent. Check your connection and retry.",
        );
      } else {
        setVoiceNotice("Transcription failed. Check your connection and try turning the microphone on again.");
      }
    } finally {
      if (posted) {
        // Already submitted: a mic restart must not discard its response (or
        // mis-scope a failed one to the cancelled mic generation).
        result = submittedTurnResult<TurnBody>(result.body);
      }
      if (sequence !== null) applyOrderedTurn(sequence, result);
      gate.release();
    }
  }

  /** Mirror a mute-intent change into both render state and the live tracks. */
  function setMuteIntent(next: boolean) {
    mutedRef.current = next;
    setMuted(next);
    streamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
  }

  /** Flip the mute intent (PR #13), keeping the ref authoritative. */
  function toggleMute() {
    setMuteIntent(!mutedRef.current);
  }

  /**
   * Provider segments of the answer the candidate is still dictating. They are
   * joined here and submitted once, when the server's semantic gate closes the
   * answer, so one spoken answer stays one assessment unit.
   */
  const pendingAnswerRef = useRef<{ generation: number; text: string }>(EMPTY_PENDING_ANSWER);
  const pendingAnswerTimerRef = useRef<PendingAnswerFallback | null>(null);
  /**
   * Monotonic count of recognised speech (provider partials and finalized
   * segments). The deadline only flushes a answer whose activity did not change
   * since it was armed, so it cannot cut a candidate off mid-sentence.
   */
  const pendingAnswerActivityRef = useRef(0);
  /**
   * A typed submit drops an open voice answer without changing the microphone
   * generation. Provider segments for that dropped answer can still arrive; the
   * armed marker rejects them until its decisive boundary closes the answer, so
   * leftover speech cannot refill the buffer or submit as a new answer. The
   * marker also holds the stream id: a reconnect replaces the speech stream and
   * never replays the old final, so the replacement stream must be accepted. A
   * newer microphone generation never matches and starts clean.
   */
  const supersededVoiceAnswerRef = useRef<SupersededVoiceAnswer | null>(null);

  /**
   * Cancel the fallback deadline. With a generation, only that generation's
   * deadline is cancelled: a late boundary for a superseded mic session must not
   * disarm the newer session's buffered answer.
   */
  function clearPendingAnswerTimer(generation?: number) {
    const timer = pendingAnswerTimerRef.current;
    if (!timer) return;
    if (generation !== undefined && timer.generation !== generation) return;
    clearTimeout(timer.handle);
    pendingAnswerTimerRef.current = null;
  }

  /**
   * Safety net for a decision that never returns (provider outage mid-gate):
   * submit the buffered answer instead of losing it. It is a quiet-window
   * deadline, not a fixed one: every new partial/final restarts it, and it
   * stands down while the bridge is draining (the drain owns that answer).
   */
  function armPendingAnswerFallback(generation: number) {
    if (!PENDING_ANSWER_FALLBACK_MS) return;
    clearPendingAnswerTimer(generation);
    const activity = pendingAnswerActivityRef.current;
    const timer: PendingAnswerFallback = {
      generation,
      activity,
      handle: setTimeout(() => {
        if (pendingAnswerTimerRef.current?.handle !== timer.handle) return;
        pendingAnswerTimerRef.current = null;
        const outcome = decidePendingAnswerDeadline({
          generation,
          armedActivity: activity,
          currentActivity: pendingAnswerActivityRef.current,
          bufferedGeneration: pendingAnswerRef.current.generation,
          draining: drainingGenerationsRef.current.has(generation),
        });
        if (outcome === "drop") return;
        // Speech arrived while this deadline ran: the server gate is still
        // holding the answer open, so wait for the next genuinely quiet window.
        if (outcome === "rearm") {
          armPendingAnswerFallback(generation);
          return;
        }
        flushPendingAnswer(generation);
      }, PENDING_ANSWER_FALLBACK_MS),
    };
    pendingAnswerTimerRef.current = timer;
  }

  /** Commit the buffered segments as this answer's single turn. */
  function flushPendingAnswer(generation: number) {
    // Take first: an answer buffered for another generation must neither be
    // flushed by this boundary nor lose its own pending deadline.
    const taken = takePendingAnswer(pendingAnswerRef.current, generation);
    if (!taken.text) return;
    pendingAnswerRef.current = taken.pending;
    clearPendingAnswerTimer(generation);
    setLiveCaption("");
    void submitLiveTranscript(taken.text, generation, {});
  }

  /** Feed a live-transcription result into the interview as a candidate turn. */
  async function submitLiveTranscript(
    text: string,
    generation: number,
    options: {
      /** Explicit user retry; replays the stored key and its original unit. */
      retry?: LiveRetry;
      /** Terminal transcript from a bridge draining after mic-off. */
      draining?: boolean;
    } = {},
  ) {    let contentText = text.trim();
    const retry = options.retry;
    const isRetry = retry !== undefined;
    const isDraining = options.draining === true;
    const canPost = () => canPostLiveTranscript({
      mounted: roomMountedRef.current,
      ended: endedRef.current,
      serverEnding: serverEndingRef.current,
      generation,
      currentGeneration: recordingGenerationRef.current,
      isRetry,
      isDraining,
    });
    if (!contentText || !canPost()) return;
    // A normal transcript is captured before the microphone can start draining,
    // so it reserves its POST gate NOW, before waiting on an older bridge's
    // drain barrier. Otherwise the mic-off terminal slot (reserved when the
    // drain starts) could post before an answer that was actually captured
    // earlier in the same microphone generation. The turn sequence is issued
    // once this answer owns the gate, so it matches dispatch order. Typed
    // answers and explicit retries remain later work and still wait for the
    // barrier before reserving.
    let sequence: number | null = null;
    let gate: ReturnType<typeof capturePostGate> | null = null;
    // The key is independent of the slot/gate, so create it before reserving
    // either: a failure here must not strand a placed drain gate.
    const idempotencyKey = retry?.key ?? newVoiceKey();
    if (!isRetry && !isDraining) {
      gate = capturePostGate();
    }
    // A draining terminal transcript is older than any typed/retried/later
    // live answer. Its slot was reserved when the drain started, BEFORE the
    // provider's final transcript arrived, so two bridges finalizing out of
    // order still POST in mic-generation order.
    const terminalSlot = isDraining ? terminalAnswerSlots.claim(generation) : null;
    if (terminalSlot) {
      const disposition = terminalAnswerSlots.offerText(terminalSlot, contentText);
      // The slot already owns the POST: merge-before-post returns here and the
      // owner posts the combined text once; after dispatch the later transcript
      // is ignored instead of creating a hidden second answer.
      if (disposition !== "owner") return;
    }
    let result: TurnResult<TurnBody> = capturedTurnResult<TurnBody>(generation, null);
    let posted = false;
    const admission = liveTranscriptAdmission({ draining: isDraining });
    try {
      if (admission === "reserve-before-drain" && terminalSlot) {
        gate = terminalSlot.gate;
      }
      const drain = bridgeDrainRef.current;
      if (drain) {
        await drain.catch(() => undefined);
        // Keep the barrier wait (it preserves capture order) but admit a
        // transcript that was received while its generation was draining even
        // if the microphone restarted before the barrier settled.
        if (!canPost()) return;
      }
      if (!gate) gate = capturePostGate();
      await gate.wait();
      // The wait may have outlived the room or applied a later turn. Recheck
      // both the room and the microphone generation immediately before POST.
      if (!canPost()) return;
      // The retry may have been queued behind a turn that moved the interview
      // to a new question. Recheck eligibility against the authoritative
      // transcript right before sending. The server also verifies the capture
      // unit for an unseen key (see expectedUnitId).
      if (retry && !canRetryLiveAnswer(messagesRef.current, retry)) {
        setLiveRetries((current) => current.filter((item) => item.key !== retry.key));
        setLiveCaption("");
        setVoiceNotice(
          "That answer can no longer be retried because the interview has moved to a new question.",
        );
        return;
      }
      // This turn now owns the POST position: issue its application sequence
      // here so apply order matches dispatch order even when a typed answer or a
      // newer-session answer reserved its gate while this drain was delivering.
      sequence = turnOrderRef.current.issue();
      // Merge any split final that arrived while this answer waited behind the
      // gate. This is synchronous with claiming the POST, so a transcript that
      // arrives from here on is ignored rather than starting a second answer.
      if (terminalSlot) contentText = terminalAnswerSlots.beginPost(terminalSlot);
      posted = true;
      const { response, body } = await withRequestDeadline(
        TURN_REQUEST_TIMEOUT_MS,
        async (signal) => {
          const request = await fetch(
            `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                contentText,
                idempotencyKey,
                // A retry carries the assessment unit where its answer was
                // captured; the server rejects an unseen key if the interview
                // has moved to another unit (stored keys still replay).
                ...(retry ? { expectedUnitId: retry.unitId } : {}),
              }),
              signal,
            },
          );
          return {
            response: request,
            body: (await request.json().catch(() => null)) as TurnBody | null,
          };
        },
      );
      // This answer was already submitted: a mic restart during the fetch must
      // not throw away its response. Only a closed room may discard it.
      if (endedRef.current) return;
      if (!roomMountedRef.current) return;
      if (!response.ok || !body) {
        // A superseded/ended room cannot accept this retry at all. Keep the
        // answer listed only for failures that might succeed on a retry.
        if (retry && body?.error?.code === "invalid_state") {
          setLiveRetries((current) => current.filter((item) => item.key !== retry.key));
          setLiveCaption("");
          setVoiceNotice(
            body.error.message ||
              "That answer can no longer be sent because the interview has moved on.",
          );
          return;
        }
        // Keep the recognised answer and its key: the server may have rolled
        // the candidate back, so replaying the same key is safe. Recheck
        // caption ownership now: a newer microphone generation may own it even
        // though this event owned it when it arrived.
        if (liveAnswerFailureOwnsCaption({
          generation,
          currentGeneration: recordingGenerationRef.current,
          serverEnding: serverEndingRef.current,
        })) {
          setLiveCaption("");
        }
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          body?.error?.message ?? "The interviewer could not accept that answer.",
        );
        return;
      }
      setLiveRetries((current) => current.filter((item) => item.key !== idempotencyKey));
      result = submittedTurnResult<TurnBody>(body);
    } catch {
      if (endedRef.current || !roomMountedRef.current) return;
      // Same recheck as the HTTP-failure path: never clear a newer session's
      // caption with a stale owner's transport failure.
      if (liveAnswerFailureOwnsCaption({
        generation,
        currentGeneration: recordingGenerationRef.current,
        serverEnding: serverEndingRef.current,
      })) {
        setLiveCaption("");
      }
      keepLiveAnswerForRetry(
        contentText,
        idempotencyKey,
        generation,
        "The answer could not be sent. Check your connection and retry.",
      );
    } finally {
      if (posted) {
        // A submitted answer keeps room lifetime even when it failed, so a mic
        // restart cannot mis-scope it to a dead generation.
        result = submittedTurnResult<TurnBody>(result.body);
      }
      if (terminalSlot) {
        // Settle the pre-reserved terminal slot exactly once and release the
        // next bridge's gate only after this answer reached the turn queue.
        terminalAnswerSlots.complete(terminalSlot, () => {
          if (sequence !== null) applyOrderedTurn(sequence, result);
        });
      } else if (gate) {
        if (sequence !== null) applyOrderedTurn(sequence, result);
        gate.release();
      }
    }
  }

  /** Open the server-side Gemini Live transcription bridge for this mic session. */
  async function openLiveBridge(): Promise<BridgeOpenResult> {
    const generation = recordingGenerationRef.current;
    const es = new EventSource(
      `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream`,
    );
    eventSourceRef.current = es;
    bridgeErrorRef.current = null;
    // This bridge's own stream identity, captured in the callbacks below. A
    // mic-off finalize clears the shared streamIdRef before DELETE returns, so
    // supersession checks must use the stream that actually emitted the event.
    const bridgeStream = createLiveBridgeStreamIdentity();
    return await new Promise<BridgeOpenResult>((resolve) => {
      let ready = false;
      let settled = false;
      // Before `ready` a failure closes the bridge so the caller can retry the
      // SAME provider. After `ready` the EventSource stays open so it can
      // reconnect — closing it would strand a live bridge with no transcript.
      const detach = () => {
        if (pendingBridgeRef.current?.es === es) pendingBridgeRef.current = null;
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        es.onmessage = null;
        es.onerror = null;
        es.close();
      };
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detach();
        bridgeErrorRef.current = message;
        resolve("failed");
      };
      // Cancel an opening handshake on mic-off. This is a distinct outcome:
      // callers abandon the acquired tracks without surfacing a bridge-failure
      // notice and, critically, without starting a PCM relay.
      pendingBridgeRef.current = {
        es,
        cancel: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          detach();
          resolve("cancelled");
        },
      };
      const timer = setTimeout(
        () => fail(LIVE_BRIDGE_TIMEOUT_MESSAGE),
        LIVE_BRIDGE_READY_TIMEOUT_MS,
      );
      es.onmessage = (event) => {
        const isCurrent = generation === recordingGenerationRef.current;
        const draining = drainingGenerationsRef.current.has(generation);
        if (!canAcceptLiveBridgeEvent({
          ended: endedRef.current,
          generation,
          currentGeneration: recordingGenerationRef.current,
          draining,
        })) {
          fail(LIVE_BRIDGE_CANCELLED_MESSAGE);
          return;
        }
        const data = parseLiveBridgeEvent(event.data);
        if (data.type === "ready") {
          // Only the active bridge may own the global stream id/retarget. A
          // draining bridge's late reconnect must not redirect new PCM.
          if (!isCurrent) return;
          const transition = nextLiveBridgeStream(streamIdRef.current, ready, data.streamId);
          if (transition.reconnected) {
            // A reconnect replaces the speech stream and never replays the old
            // answer's decisive final. Drop a typed-superseded marker armed on
            // the replaced stream so the new stream's first answer is accepted.
            supersededVoiceAnswerRef.current = null;
            // The bridge reconnected: retarget queued PCM posts and release the
            // superseded server stream instead of posting into a closed one.
            streamIdRef.current = transition.streamId;
            bridgeStream.set(transition.streamId);
            bridgeRetargetRef.current?.(transition.streamId);
            // The new stream has no playback state yet: if the interviewer is
            // already speaking, tell it now rather than waiting for the next
            // playback transition.
            speakingReporter.sync();
            const previous = liveBridgeStreamToRelease(transition);
            if (previous) {
              void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(previous)}`, { method: "DELETE" }).catch(() => undefined);
            }
            return;
          }
          ready = true;
          settled = true;
          if (pendingBridgeRef.current?.es === es) pendingBridgeRef.current = null;
          streamIdRef.current = transition.streamId;
          bridgeStream.set(transition.streamId);
          streamModeRef.current = true;
          // Playback may have started while the microphone (and therefore the
          // bridge) was off; sync tells the new stream it is still speaking.
          speakingReporter.sync();
          clearTimeout(timer);
          // Keep the bridge open: it must keep delivering transcripts.
          resolve("opened");
        } else if (data.type === "partial") {
          // Speech from an answer a typed submit superseded belongs to the
          // dropped answer: it must not publish a stale draft or duck the
          // interviewer replying to the typed turn.
          if (belongsToSupersededVoiceAnswer(
            supersededVoiceAnswerRef.current,
            generation,
            bridgeStream.get(),
          )) {
            return;
          }
          // A draining bridge must not publish a stale draft over the new mic
          // session's caption. Only its terminal transcript is still useful.
          if (!liveBridgeEventOwnsUi({
            current: isCurrent,
            serverEnding: serverEndingRef.current,
          })) {
            return;
          }
          // A partial is not a barge-in: it may be a backchannel. Duck the
          // interviewer briefly and let the server's semantic decision emit a
          // `yield` if the candidate is really taking the turn.
          bargeIn.partial({
            duck: duckInterviewer,
            restore: restoreInterviewer,
          });
          // Recognised speech: restart the buffered answer's quiet window.
          pendingAnswerActivityRef.current += 1;
          setLiveCaption(data.text);
        } else if (isLiveBridgeYield(event.data)) {
          // Server semantic barge-in: the candidate is taking the turn.
          if (!liveBridgeEventOwnsUi({
            current: isCurrent,
            serverEnding: serverEndingRef.current,
          })) {
            return;
          }
          bargeIn.yield({
            duck: duckInterviewer,
            restore: restoreInterviewer,
            interrupt: interruptInterviewer,
          });
        } else if (data.type === "transcript") {
          // A typed submit superseded this voice answer. Its late segments must
          // not enter the pending buffer, interrupt the typed reply, or submit
          // once the decisive boundary arrives; the marker is disarmed there.
          if (belongsToSupersededVoiceAnswer(
            supersededVoiceAnswerRef.current,
            generation,
            bridgeStream.get(),
          )) {
            return;
          }
          // A draining bridge may still submit its terminal answer, but it must
          // not interrupt the closing reply or steal the new session's caption.
          const ownsUi = liveBridgeEventOwnsUi({
            current: isCurrent,
            serverEnding: serverEndingRef.current,
          });
          if (ownsUi) {
            bargeIn.transcript({
              duck: duckInterviewer,
              restore: restoreInterviewer,
              interrupt: interruptInterviewer,
            });
            setLiveCaption(data.text);
          }
          pendingAnswerActivityRef.current += 1;
          // The final answer may arrive after the candidate restarted the mic;
          // the old bridge is draining, so submit it as room-lifetime work
          // without accepting its later drafts.
          if (draining) {
            void submitLiveTranscript(data.text, generation, { draining });
            return;
          }
          // Hold the segments of this answer until the server's semantic gate
          // says the candidate finished. Posting per provider final cut answers
          // at every pause: the first part committed, the interview advanced,
          // and the rest was attached to the next question or rejected.
          pendingAnswerRef.current = appendPendingSegment(
            pendingAnswerRef.current,
            generation,
            data.text,
          );
          armPendingAnswerFallback(generation);
        } else if (data.type === "final") {
          // A boundary arrived: its decisive owner (or the active drain)
          // publishes the answer, so the quiet-window deadline must stand down.
          clearPendingAnswerTimer(generation);
          if (data.decisive) {
            const superseded = supersededVoiceAnswerRef.current;
            if (superseded?.generation === generation) {
              // This answer is closed: later speech is a new answer and is
              // accepted normally again.
              supersededVoiceAnswerRef.current = null;
            }
            if (draining) {
              // Preserve the boundary in the ordered slots: a later completed
              // answer must not merge into this still-unposted text.
              terminalAnswerSlots.closeAnswer(generation);
            } else {
              flushPendingAnswer(generation);
            }
          }
        } else if (data.type === "holding") {
          // The gate examined a provider boundary and kept the answer open. The
          // next quiet window gets a fresh deadline; this must not submit a
          // half-spoken answer while the candidate is still talking.
          if (!draining && !belongsToSupersededVoiceAnswer(
            supersededVoiceAnswerRef.current,
            generation,
            bridgeStream.get(),
          )) {
            armPendingAnswerFallback(generation);
          }
        } else if (data.type === "error") {
          if (!liveBridgeEventOwnsUi({
            current: isCurrent,
            serverEnding: serverEndingRef.current,
          })) {
            return;
          }
          const message = data.message ?? LIVE_BRIDGE_FAILED_MESSAGE;
          if (!ready) fail(message);
          else setVoiceNotice(message);
        }
      };
      es.onerror = () => {
        // finalizeLiveBridge deliberately DELETEs the stream and waits for the
        // server to close SSE; that expected error is not a dropped connection.
        if (finalizingBridgeRef.current === es) return;
        if (!ready) fail(LIVE_BRIDGE_CONNECT_FAILED_MESSAGE);
        else setVoiceNotice(LIVE_BRIDGE_LOST_MESSAGE);
      };
    });
  }

  async function startMic() {
    const customMode = interview.runtimeMode === "custom";
    // One microphone request at a time: a second activation while the first is
    // pending is ignored instead of acquiring a second stream (and leaking it).
    // A closing server endCall must also not reopen capture.
    if (
      acquisitionPendingRef.current ||
      recorderRef.current?.state === "recording" ||
      ended ||
      serverEndingRef.current
    ) {
      return;
    }
    setVoiceNotice(null);
    // Unresolved retries belong to the candidate, not the mic session: a mic
    // restart must not erase their text or idempotency keys. They are removed
    // only when the candidate retries them or a submission with their key
    // succeeds.
    batchLoopRef.current = null;
    acquisitionPendingRef.current = true;
    // Explicit mic-on intent; a Mute click during acquisition overwrites it.
    mutedRef.current = false;
    const generation = ++recordingGenerationRef.current;
    bridgeRetargetRef.current = null;
    try {
      // Normally prefetched on mount. Only a slow first load still needs a
      // request here — getUserMedia stays as close to the tap as possible so
      // mobile browsers still show the permission prompt.
      let mode = asrModeRef.current;
      if (!mode) {
        const configResponse = await fetch(
          `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/config`,
        );
        if (generation !== recordingGenerationRef.current || ended) return;
        // Never acquire the microphone when no ASR provider is configured: the
        // failure must be shown while typed answers remain available.
        if (!configResponse.ok) {
          const configBody = (await configResponse.json().catch(() => null)) as { error?: { message?: string } } | null;
          setVoiceNotice(
            customMode
              ? configBody?.error?.message ?? ASR_SETUP_REQUIRED
              : configBody?.error?.message ?? "Speech-to-text is not configured. You can type your answer instead.",
          );
          // Reset the rendered mute state too: startMic() set the mic-on intent
          // before this failure, so the UI must not show an enabled microphone.
          setMuteIntent(true);
          return;
        }
        const config = (await configResponse.json().catch(() => null)) as { mode?: string } | null;
        if (config?.mode !== "stream" && config?.mode !== "batch") {
          setVoiceNotice(
            customMode
              ? ASR_UNAVAILABLE
              : "Speech-to-text is not available. You can type your answer instead.",
          );
          setMuteIntent(true);
          return;
        }
        mode = config.mode;
        if (generation !== recordingGenerationRef.current || ended) return;
      }
      // A Mute click while ASR config was pending is newer than this
      // activation: do not acquire the microphone after mic-off.
      if (mutedRef.current) return;

      // Prefer the microphone chosen in the waiting room (seeded into micIdRef
      // after mount); "ideal" falls back to the browser default when that
      // device is missing or no longer available.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: micIdRef.current ? { deviceId: { ideal: micIdRef.current } } : true,
      });
      if (generation !== recordingGenerationRef.current || ended) {
        // The room ended/unmounted or a newer activation started while the
        // permission prompt was open: release every track.
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        return;
      }
      // A Mute click while the permission prompt was pending wins over this
      // activation: release every returned track BEFORE the mode branch, so
      // neither a live bridge nor a batch recorder can start for a muted room.
      if (abandonAcquiredStream({ muted: mutedRef.current, bridge: null })) {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        return;
      }
      // Keep the track-enabled intent for the unmuted case: the ref is read
      // after the last await, so a newer mute click is still honoured.
      const trackEnabled = acquisitionTrackEnabled(() => mutedRef.current);
      stream.getAudioTracks().forEach((track) => { track.enabled = trackEnabled; });
      streamRef.current = stream;

      if (mode === "stream") {
        const bridge = await openLiveBridge();
        if (abandonAcquiredStream({ bridge })) {
          // Mic-off cancelled the handshake: stop the acquired tracks and clear
          // this stream, then return BEFORE starting any relay. A relay started
          // with a stale stream id can never be stopped by a later teardown.
          // Cancellation is not a bridge failure, so no notice is surfaced.
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        if (bridge === "failed") {
          // A bridge failure must stay on the configured streaming provider:
          // never silently switch to batch transcription. The mic is released
          // and the failure is surfaced for an explicit retry.
          setVoiceNotice(bridgeErrorRef.current ?? "Live transcription could not start. You can type your answer instead.");
          // The mode is prefetched on mount; a failed bridge means the owner's
          // ASR configuration may have changed since. Force the next activation
          // to re-read /asr/config instead of retrying a stale mode forever.
          asrModeRef.current = null;
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          setMuteIntent(true);
          return;
        }
        if (generation !== recordingGenerationRef.current || ended) {
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        // Capture this bridge's id once and serialize PCM posts per stream:
        // each window is sent only after the previous one completes, so the
        // server's arrival order matches capture order. An older bridge can
        // never have its windows retargeted to a newer stream id, except by an
        // explicit reconnect of this same bridge.
        let activeId = streamIdRef.current;
        if (!activeId) {
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        const retarget = (newId: string) => { activeId = newId; };
        bridgeRetargetRef.current = retarget;
        // Capture this bridge's SSE object: a mic restart may install a newer
        // one before a relay failure is reported.
        const relayEventSource = eventSourceRef.current;
        let relayStopped = false;
        const handlePcmFailure = (reason: PcmUploadFailure) => {
          // A failure from an old bridge must not mute or notify the newer mic
          // session that replaced it. The bridge itself is still finalized.
          const stillCurrent =
            generation === recordingGenerationRef.current &&
            streamRef.current === stream;
          if (stillCurrent) {
            setVoiceNotice(
              reason === "overflow"
                ? "Live transcription fell behind, so the microphone was turned off. Turn it on again to continue."
                : reason === "timeout"
                  ? "Live audio upload took too long, so the microphone was turned off. Turn it on again to continue."
                  : "Live audio could not be sent, so the microphone was turned off. Turn it on again to continue.",
            );
            setMuteIntent(true);
          }
          // Finalize THIS bridge only; by the time an upload fails the
          // candidate may already have started a newer mic session.
          void startLiveBridgeDrain({
            generation,
            streamId: activeId,
            eventSource: relayEventSource,
            stream,
            retarget,
          });
        };
        const uploader = createBoundedPcmUploader({
          upload: (base64, signal) => {
            // The stream id travels in the URL so the server can key this
            // window's arrival rank before reading the PCM body.
            const streamId = activeId;
            if (!streamId) return Promise.resolve(); // no bridge to receive it
            return fetch(
              `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(streamId)}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ streamId, audioBase64: base64 }),
                signal,
              },
            ).then((response) => {
              // A rejected HTTP response is a delivery failure, not a delivered
              // window; the uploader must stop the relay instead of dropping it.
              assertPcmUploadOk(response);
            });
          },
          onFailure: handlePcmFailure,
          // Round-trip time can exceed the 256 ms window on a slow link; merge
          // windows that queue behind an in-flight request instead of drifting.
          merge: mergePcmBase64,
        });
        const stopRelay = startPcmRelay(stream, (base64) => {
          if (relayStopped) return;
          // Healthy uploads stay strictly ordered; the uploader bounds both the
          // pending-window count and each request's lifetime.
          uploader.push(base64);
        }, { isActive: () => !endedRef.current });
        // Capture teardown is idempotent: a graceful drain may be in progress
        // when End/unmount escalates to discard, and both paths may run.
        let relayCaptureStopped = false;
        const stopRelayCapture = () => {
          if (relayCaptureStopped) return;
          relayCaptureStopped = true;
          relayStopped = true;
          if (bridgeRetargetRef.current === retarget) bridgeRetargetRef.current = null;
          stopRelay();
        };
        const shutdownRelay = (discard: boolean) => {
          stopRelayCapture();
          return uploader.stop({ discard });
        };
        let cancelRelay: (() => void) | null = null;
        const removeCancelHandle = () => {
          if (cancelRelay) relayCancelsRef.current.delete(cancelRelay);
        };
        (stream as MediaStream & { __stopRelay?: (drain?: boolean) => Promise<void> }).__stopRelay = async (drain = true) => {
          try {
            // Mic-off drains already-queued windows before DELETE. Room
            // teardown discards them and aborts the active upload instead.
            await shutdownRelay(!drain);
          } finally {
            removeCancelHandle();
          }
        };
        // Kept until the uploader settles, so End/unmount can stop queued PCM
        // even after a newer bridge replaced this one.
        cancelRelay = () => {
          removeCancelHandle();
          void shutdownRelay(true);
        };
        relayCancelsRef.current.add(cancelRelay);
        if (mutedRef.current) {
          // A Mute click arrived while the bridge was opening: honour it.
          void startLiveBridgeDrain({
            generation,
            streamId: activeId,
            eventSource: eventSourceRef.current,
            stream,
            retarget,
          });
          return;
        }
        streamModeRef.current = true;
        setMuteIntent(false);
        return;
      }
      // A generation change or end/unmount must not resume batch acquisition.
      if (generation !== recordingGenerationRef.current || ended) {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === stream) streamRef.current = null;
        return;
      }

      // Each window is a complete recording: stop the recorder at the boundary,
      // submit the finished file, then restart on the same stream. Timeslice
      // blobs are not guaranteed to be independently decodable.
      let pending: Blob[] = [];
      let finished = false;
      let forceCancel = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const releaseStream = () => {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === stream) streamRef.current = null;
      };
      const flushPending = (mimeType: string) => {
        if (pending.length === 0) return;
        const mime = mimeType || "audio/webm";
        const window = new Blob(pending, { type: mime });
        pending = [];
        void submitWindow(window, mime);
      };
      const stopLoop = (finalFlush: boolean) => {
        if (finished) return;
        finished = true;
        forceCancel = !finalFlush;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        batchLoopRef.current = null;
        const recorder = recorderRef.current;
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // Already stopped while the tracks were released.
          }
        } else {
          releaseStream();
        }
      };
      const scheduleNext = () => {
        if (finished || generation !== recordingGenerationRef.current || ended) return;
        timer = setTimeout(() => {
          timer = null;
          const recorder = recorderRef.current;
          if (recorder && recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              // A mic-off/end already stopped it.
            }
          }
        }, RECORDING_WINDOW_MS);
      };
      const createRecorder = (): MediaRecorder => {
        const recorder = new MediaRecorder(stream);
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) pending.push(event.data);
        };
        recorder.onstop = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          const cancel = isCancelledRecordingWindow({
            forceCancel,
            generation,
            currentGeneration: recordingGenerationRef.current,
            ended,
            cancelled: cancelledRecorderRef.current === recorder,
          });
          if (cancelledRecorderRef.current === recorder) cancelledRecorderRef.current = null;
          if (!cancel) flushPending(recorder.mimeType);
          if (recorderRef.current === recorder) recorderRef.current = null;
          if (cancel || finished) {
            releaseStream();
            return;
          }
          try {
            const next = createRecorder();
            recorderRef.current = next;
            next.start();
            scheduleNext();
          } catch {
            // Recorder could not be recreated; do not keep the mic live.
            releaseStream();
          }
        };
        return recorder;
      };
      batchLoopRef.current = { stop: stopLoop };
      try {
        const recorder = createRecorder();
        recorderRef.current = recorder;
        recorder.start();
        scheduleNext();
      } catch (error) {
        batchLoopRef.current = null;
        releaseStream();
        throw error;
      }
      // A Mute click during recorder setup wins over this activation.
      if (!mutedRef.current) setMuted(false);
      else batchLoopRef.current?.stop(false);
    } catch {
      // A failure anywhere after acquisition (including PCM relay setup) must
      // tear down the bridge and the tracks, not merely show a notice.
      const stream = streamRef.current;
      void (stream as (MediaStream & { __stopRelay?: (drain?: boolean) => Promise<void> }) | null)?.__stopRelay?.(false);
      if (streamModeRef.current) {
        const id = streamIdRef.current;
        if (id) {
          void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
        }
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
        streamModeRef.current = false;
        streamIdRef.current = null;
        bridgeRetargetRef.current = null;
      }
      stream?.getTracks().forEach((track) => stopCaptureTrack(track));
      streamRef.current = null;
      setMuted(true);
      mutedRef.current = true;
      setVoiceNotice("Microphone access was not granted. You can type your answer instead.");
    } finally {
      acquisitionPendingRef.current = false;
    }
  }

  // Apply the waiting-room choice after mount (sessionStorage is browser-only,
  // so reading it during render would break SSR hydration). A stored "mic on"
  // is the candidate's join decision and starts capture; the LiveKit room
  // already honours the same preference. A direct room link has no stored
  // choice, so it keeps the microphone off until the candidate turns it on.
  // Declared after startMic so the callback never reads an early binding.
  useEffect(() => {
    const preferences = readStoredDevicePreferences();
    micIdRef.current = preferences?.micId ?? null;
    if (!preferences || preferences.muted) return;
    // Deferred one task: starting the microphone settles UI state, and the
    // timer also lets the cleanup cancel a start whose room already unmounted.
    const timer = setTimeout(() => { void startMic(); }, 0);
    return () => clearTimeout(timer);
    // Mount-only: a dependency on startMic would re-run this on every render
    // and open a second capture for the same session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Start finalizing one bridge and expose a barrier new live captures wait
   * for. This preserves capture order when the candidate turns the mic back on
   * before the old provider's terminal transcript arrives.
   */
  function startLiveBridgeDrain(scope?: LiveBridgeFinalizeScope): Promise<void> {
    const drainedGeneration = scope?.generation ?? recordingGenerationRef.current;
    // Reserve one expandable POST position for every answer this drain may still
    // deliver. A typed answer or newer microphone session that arrives after
    // the drain started reserves behind the whole group, not just its first
    // answer, so a later drained answer cannot be overtaken mid-drain.
    if (!drainGateGroupsRef.current.has(drainedGeneration)) {
      drainGateGroupsRef.current.set(
        drainedGeneration,
        turnPostQueueRef.current.reserveGroup(),
      );
    }
    // Reserve the terminal answer's POST slot synchronously, before any await
    // and before the provider's final transcript can arrive. A mic restart may
    // finalize a second bridge (and receive its transcript) first; the earlier
    // generation's slot still owns the earlier sequence.
    terminalAnswerSlots.reserve(drainedGeneration);
    // A buffered answer that was still being dictated is final now: move it out
    // of the shared buffer (a newer mic session may have its own) so it is
    // submitted through the terminal slot once the provider has drained.
    const pendingBeforeDrain = takePendingAnswer(pendingAnswerRef.current, drainedGeneration);
    pendingAnswerRef.current = pendingBeforeDrain.pending;
    clearPendingAnswerTimer(drainedGeneration);
    const drain = finalizeLiveBridge(scope);
    const prior = bridgeDrainRef.current;
    const barrier = prior ? prior.then(() => drain, () => drain) : drain;
    bridgeDrainRef.current = barrier;
    // Dispatch the buffered answer only AFTER the barrier is installed:
    // submitLiveTranscript claims the slot synchronously and then waits behind
    // the drain, so its POST happens only once the provider's trailing
    // transcript has arrived. That transcript merges into the same still
    // unposted slot instead of being dropped by an early POST.
    if (pendingBeforeDrain.text) {
      void submitLiveTranscript(pendingBeforeDrain.text, drainedGeneration, { draining: true });
    }
    void barrier.then(
      () => {
        if (bridgeDrainRef.current === barrier) bridgeDrainRef.current = null;
      },
      () => {
        if (bridgeDrainRef.current === barrier) bridgeDrainRef.current = null;
      },
    );
    return barrier;
  }

  /**
   * Mic-off on the live bridge: stop capture, but keep SSE open while DELETE
   * finalizes so the provider's last transcript can still reach the UI. The
   * server ends the stream on its terminal event; a bounded wait covers a
   * provider that never reports completion.
   */
  async function finalizeLiveBridge(scope?: LiveBridgeFinalizeScope) {
    // The generation whose bridge is draining. It stays accepted for its
    // terminal transcript even if a new mic session has already started.
    const generation = scope?.generation ?? recordingGenerationRef.current;
    drainingGenerationsRef.current.set(
      generation,
      (drainingGenerationsRef.current.get(generation) ?? 0) + 1,
    );
    const id = scope ? scope.streamId : streamIdRef.current;
    const es = scope ? scope.eventSource : eventSourceRef.current;
    const stream = scope ? scope.stream : streamRef.current;
    const retarget = scope ? scope.retarget : bridgeRetargetRef.current;
    // The bridge is closing: drop any pending duck restore and detach playback
    // reporting from this stream. The audio may still be playing, so keep the
    // playback state for the next bridge's sync().
    bargeIn.reset({ duck: duckInterviewer, restore: restoreInterviewer });
    // Target this bridge's saved id, not whatever stream is current now: a
    // mic restart may already have installed bridge B while this one drains.
    speakingReporter.detach(id);
    try {
      // Mark BEFORE the first await/DELETE: the server closes SSE on finalize and
      // that expected error must not surface as "connection lost".
      if (es) finalizingBridgeRef.current = es;
      // Stop generating PCM but let queued posts reach the server before DELETE
      // finalizes the stream. A timed-out drain escalates to discard/abort so
      // queued windows cannot start a POST into the stream being deleted.
      const relay = stream as (MediaStream & {
        __stopRelay?: (drain?: boolean) => Promise<void>;
      }) | null;
      const drainOutcome = await waitForSettlement(
        relay?.__stopRelay?.(true),
        STREAM_FINALIZE_TIMEOUT_MS,
      );
      if (drainOutcome === "timed-out") {
        await relay?.__stopRelay?.(false);
      }
      // A mic-on during the waits may have installed a newer bridge. Clear only
      // state that still belongs to the bridge being finalized, so toggleMic can
      // still finalize the newer one; DELETE/SSE below use this bridge's saved
      // id and object regardless of what replaced it.
      if (streamIdRef.current === id) {
        streamModeRef.current = false;
        streamIdRef.current = null;
      }
      if (bridgeRetargetRef.current === retarget) bridgeRetargetRef.current = null;
      if (id) {
        await withDeadline(
          fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined),
          STREAM_FINALIZE_TIMEOUT_MS,
        );
      }
      if (es) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            es.removeEventListener("error", finish);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, STREAM_FINALIZE_TIMEOUT_MS);
          es.addEventListener("error", finish);
        });
      }
      es?.close();
      if (eventSourceRef.current === es) eventSourceRef.current = null;
      if (finalizingBridgeRef.current === es) finalizingBridgeRef.current = null;
      // Stop and clear only this capture; a mic-on during the finalize wait may
      // already have installed a newer stream.
      stream?.getTracks().forEach((track) => stopCaptureTrack(track));
      if (streamRef.current === stream) streamRef.current = null;
    } finally {
      const remaining = (drainingGenerationsRef.current.get(generation) ?? 1) - 1;
      if (remaining <= 0) {
        drainingGenerationsRef.current.delete(generation);
        // The bridge can no longer emit a terminal transcript. If none arrived,
        // settle its pre-reserved slot as a no-op so later answers are not
        // blocked by a silent capture; a claimed slot settles in its own POST.
        terminalAnswerSlots.abandon(generation);
        // Close the drain's expandable POST position: later reserved work (a
        // typed answer or newer microphone session) proceeds once every answer
        // this drain placed has settled, even on failure.
        const gateGroup = drainGateGroupsRef.current.get(generation);
        if (gateGroup) {
          drainGateGroupsRef.current.delete(generation);
          gateGroup.close();
        }
      } else {
        drainingGenerationsRef.current.set(generation, remaining);
      }
    }
  }

  /** Candidate-initiated End stops playback and capture immediately. */
  function endInterviewNow() {
    interruptInterviewer();
    setState("listening");
    releaseRecording(true);
    markEnded();
    setOverlayOpen(false);
  }

  function toggleMic() {
    // The closing reply still owns the room: do not start a new capture.
    if (serverEndingRef.current) return;
    unlockAudio();
    if (!muted) {
      // Explicit mic-off intent: the ref stays authoritative while the bridge
      // drains and the tracks are released asynchronously.
      mutedRef.current = true;
      setMuted(true);
      // Mic-off ends any duck window/timer and detaches playback reporting from
      // this stream; playback itself may continue for the next bridge's sync().
      bargeIn.reset({ duck: duckInterviewer, restore: restoreInterviewer });
      speakingReporter.detach();
      // An opening handshake is never allowed to linger on mic-off: cancel it
      // and release the tracks startMic already acquired, regardless of an
      // earlier bridge's stream mode or a stale recorder. Otherwise the 12s
      // "ready" wait would keep acquisitionPendingRef stuck after a Mute click.
      const pending = pendingBridgeRef.current;
      if (pending) {
        pending.cancel();
        const acquired = streamRef.current;
        acquired?.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === acquired) streamRef.current = null;
      }
      if (streamModeRef.current) {
        // An earlier, already-open bridge still drains so its final transcript
        // can reach the UI before DELETE finalizes the stream.
        void startLiveBridgeDrain();
      } else if (batchLoopRef.current) {
        // onstop flushes the final complete window before releasing the tracks.
        batchLoopRef.current.stop(true);
      } else if (recorderRef.current) {
        recorderRef.current.stop();
      }
      streamRef.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
      setMuteIntent(true);
      return;
    }
    // Record the explicit mic-on intent in both ref and render state before the
    // async acquisition, so a Mute click during getUserMedia is observed by
    // acquisitionTrackEnabled above; startMic re-checks it after every await.
    toggleMute();
    void startMic();
  }

  const transcriptLines = interviewTranscriptLines(messages, liveCaption);
  // Playback of an earlier reply can move `state` to "speaking" while this
  // typed request is still pending. The form lock must follow the request, not
  // only the room indicator.
  const typedForm = typedAnswerForm({
    thinking: state === "thinking",
    typedPending,
    draft,
    serverEnding: serverEndingRef.current,
  });

  return {
    title: `Mock Interview for ${interview.jobRole}`,
    subtitle: `${interview.categoryNameSnapshot} · ${evaluationModeLabel(interview.evaluationMode)} mode`,
    isAgentSpeaking: state === "speaking",
    isUserSpeaking: false,
    muted,
    transcriptLines,
    onToggleMute: toggleMic,
    agentState: state === "speaking" ? "Speaking" : state === "thinking" ? "Thinking" : "Listening",
    micActive: !muted,
    typed: {
      value: draft,
      onChange: (value) => {
        // A candidate edit invalidates any in-flight transcription result and
        // the typed retry key for the previous draft.
        draftRevisionRef.current += 1;
        pendingKeyRef.current = null;
        setDraft(value);
      },
      onSubmit: () => void send(),
      maxLength: 5000,
      ariaLabel: "Your interview answer",
      inputDisabled: typedForm.locked,
      submitDisabled: !typedForm.canSubmit,
      submitPending: typedForm.submitPending,
      submitVariant: "primary",
    },
    footerBelow: ended ? undefined : (
      <div className="flex justify-center">
        <EndInterviewButton
          token={token}
          feedbackHref={`/dashboard/interview/${interview.sessionId}/feedback`}
          onEnded={endInterviewNow}
        />
      </div>
    ),
    notices: (
      <>
        {voiceNotice ? <p className="text-sm text-amber-300" role="status">{voiceNotice}</p> : null}
        {!ended ? liveRetries.map((retry) => (
          <button
            key={retry.key}
            type="button"
            className="btn-ghost self-center"
            onClick={() => {
              // The retry must stay in the assessment unit its answer belonged
              // to. A later unit in the transcript means the original unit was
              // closed, so a POST would append this answer to a newer question.
              const movedOn = !canRetryLiveAnswer(messages, retry);
              setLiveRetries((current) => current.filter((item) => item.key !== retry.key));
              if (movedOn) {
                setVoiceNotice("That answer can no longer be retried because the interview has moved to a new question.");
                return;
              }
              void submitLiveTranscript(retry.text, retry.generation, { retry });
            }}
          >
            Retry answer
          </button>
        )) : null}
      </>
    ),
    error,
    ended: ended
      ? { message: "The interview has ended. Your transcript has been saved.", variant: "inline" }
      : undefined,
    overlay: {
      open: overlayOpen,
      onToggle: () => setOverlayOpen((open) => !open),
      headingId: "conversation-heading",
      ariaLabel: "Live transcription",
      emptyMessage: "No turns yet. Introduce yourself to begin.",
      children:
        messages.length === 0 && !liveCaption.trim() ? undefined : (
          <>
            {messages.map((message) => (
              <div key={message.sequenceNumber} className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${message.speakerType === "candidate" ? "self-end bg-emerald-400/15 text-ink" : "self-start bg-raised text-ink-soft"}`}>
                <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                  {message.speakerType === "candidate" ? "You" : "AI"} · {messageKindLabel(message)}
                </span>
                {message.contentText}
              </div>
            ))}
            {liveCaption.trim() ? (
              <div className="max-w-[90%] self-end rounded-2xl bg-emerald-400/15 px-4 py-2 text-sm text-ink">
                <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                  You
                </span>
                {liveCaption.trim()}
              </div>
            ) : null}
          </>
        ),
    },
  };
}
