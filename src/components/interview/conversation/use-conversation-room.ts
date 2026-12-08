"use client";

/**
 * The single conversation-room hook. It is surface-agnostic: the planner page
 * and the mock interview room provide a script and an adapter, and every
 * provider, model or wire detail stays inside the adapter.
 *
 * Behaviour owned here:
 * - starting the call once per mount (and surviving StrictMode replays),
 * - muting as a submit gesture (flush before capture stops),
 * - completion releasing capture through the stop-only operation,
 * - half-duplex microphone level, including the synchronous speaking ref,
 * - ordered voice/typed commits with a typed answer dropping only the utterance
 *   it replaced (speech after typing still submits),
 * - visible, retryable errors,
 * - completion (script.complete) before the closing is spoken
 *   (adapter.finish(script.closing)),
 * - teardown of subscriptions, level monitoring and the adapter.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ConversationAdapter,
  ConversationEvent,
  ConversationLine,
  ConversationScript,
  ConversationStatus,
  DiscardResult,
  TurnSource,
} from "@/lib/interview/conversation/contract";
import {
  MIC_LEVEL_SAMPLE_MS,
  computeMicRms,
  createMicSpeakingGate,
  micRelayActive,
} from "./mic-level";

/**
 * Retryable adapter codes that mean the room itself is gone. A fresh adapter is
 * the only recovery (the realtime adapter's `start()` is once-only), so a retry
 * that replays the last action cannot bring the candidate back. These are the
 * codes the realtime adapter reports for a dropped connection, a refused room,
 * an opening that never arrives and a finish the worker never confirms.
 */
const REJOIN_ERROR_CODES: ReadonlySet<string> = new Set([
  "room_disconnected",
  "room_connect_failed",
  "worker_silent",
  "worker_done_timeout",
]);

function requiresRejoin(error: { code: string; retryable: boolean }): boolean {
  return error.retryable && REJOIN_ERROR_CODES.has(error.code);
}

export interface ConversationTranscriptLine {
  speaker: "You" | "AI Interviewer";
  text: string;
}

/** The independently openable transcript overlay, without any JSX. */
export interface ConversationOverlayView {
  open: boolean;
  onToggle: () => void;
  headingId: string;
  emptyMessage: string;
  lines: readonly ConversationTranscriptLine[];
}

export interface ConversationRoomView {
  status: ConversationStatus;
  error: string | null;
  transcriptLines: ConversationTranscriptLine[];
  overlay: ConversationOverlayView;
  candidateCaption: string;
  isUserSpeaking: boolean;
  isAgentSpeaking: boolean;
  /** Current microphone RMS, 0 when the level monitor is not running. */
  micLevel: number;
  micOn: boolean;
  micBusy: boolean;
  typedDraft: string;
  setTypedDraft: (value: string) => void;
  onToggleMute: () => void;
  submitTyped: (text: string) => void;
  /** Re-attempts the last failed action once; null when there is nothing to retry. */
  retry: (() => void) | null;
  /**
   * A retryable room/disconnect failure needs a fresh connection, which a retry
   * cannot provide: the realtime adapter's `start()` is once-only. It is set
   * when the adapter reports one of `REJOIN_ERROR_CODES`, and it deliberately
   * does not depend on `retry`: a successful typed answer clears its retry
   * record so it cannot be replayed, and the room can still drop afterwards.
   * Cleared when a new start attempt begins or the room reaches `done`; a page
   * renders its rejoin affordance from this flag, not from `retry`.
   */
  rejoinRequired: boolean;
  finish: () => void;
}

/* -------------------------------------------------------------------------- */
/* Pure commit-ordering helpers                                                */
/* -------------------------------------------------------------------------- */

interface VoiceAnswer {
  text: string;
  itemId?: string;
}

export interface CommitOrderState {
  /** Transport item ids already handed to the adapter. */
  submittedItemIds: readonly string[];
  /** The latest final voice answer waiting for its turnCommitted event. */
  pendingVoice: VoiceAnswer | null;
  /** Buffered voice that a typed answer replaced for the same turn. */
  supersededVoice: VoiceAnswer | null;
  /**
   * Transport item ids a typed answer replaced. Retained for the room lifetime:
   * a late final or a replay of that item must never commit.
   */
  supersededItemIds: readonly string[];
  /**
   * Transport item ids the adapter reported as already committed (including
   * answers restored from storage on hydration). A caption for one of these is
   * a replay of persisted history, never a new submission.
   */
  committedItemIds: readonly string[];
}

export const EMPTY_COMMIT_ORDER: CommitOrderState = {
  submittedItemIds: [],
  pendingVoice: null,
  supersededVoice: null,
  supersededItemIds: [],
  committedItemIds: [],
};

export type CommitOrderEvent =
  | { type: "voiceFinal"; text: string; itemId?: string }
  | { type: "typed"; text: string; buffered?: VoiceAnswer | null }
  | { type: "turnCommitted"; text: string; id?: string };

export type CommitDropReason = "replayed" | "superseded" | "committed";

export interface CommitOrderResult {
  state: CommitOrderState;
  /** The one answer to submit now, or null. */
  submit: { text: string; source: TurnSource } | null;
  /** The buffered voice a typed submit replaced (for restoration on failure). */
  superseded: VoiceAnswer | null;
  /** Why a voice final was displayed but not submitted. */
  dropped: CommitDropReason | null;
}

function sameBufferedVoice(a: VoiceAnswer, b: VoiceAnswer): boolean {
  if (a.itemId && b.itemId) return a.itemId === b.itemId;
  const left = a.text.trim();
  const right = b.text.trim();
  // A buffered partial is a prefix of its own final. A final that is shorter
  // than the buffered text (or merely shares a prefix) is a different answer:
  // dropping it would hide speech the candidate really said.
  return left === right || (left.length > 0 && right.startsWith(left));
}

/**
 * Has a typed answer already replaced this voice submission? The queue checks
 * this again before dispatch, because a replacement can arrive while the voice
 * answer is still waiting behind an earlier turn.
 */
export function isSupersededVoice(
  state: CommitOrderState,
  voice: VoiceAnswer,
): boolean {
  if (voice.itemId && state.supersededItemIds.includes(voice.itemId)) {
    return true;
  }
  return (
    state.supersededVoice !== null &&
    sameBufferedVoice(state.supersededVoice, voice)
  );
}

/**
 * Decide what a candidate event commits. Voice finals are deduplicated by the
 * transport item id (a replayed item is dropped, a repeated answer from a
 * distinct item is kept). A typed answer supersedes the buffered voice answer
 * for that turn and clears its caption, but a genuinely newer voice answer
 * still commits afterwards.
 */
export function nextCommitAction(
  state: CommitOrderState,
  event: CommitOrderEvent,
): CommitOrderResult {
  if (event.type === "voiceFinal") {
    const text = event.text.trim();
    if (!text) {
      return { state, submit: null, superseded: null, dropped: null };
    }
    if (event.itemId && state.committedItemIds.includes(event.itemId)) {
      // A restored answer may still be echoed as a caption. It is history, not
      // a new turn: submitting it would repost every saved answer on reload.
      return { state, submit: null, superseded: null, dropped: "committed" };
    }
    if (event.itemId && state.supersededItemIds.includes(event.itemId)) {
      // The item id alone keeps this utterance suppressed now, so the text-only
      // identity is no longer needed and must not drop a future no-id answer.
      const supersededVoice =
        state.supersededVoice?.itemId === event.itemId
          ? null
          : state.supersededVoice;
      return {
        state:
          supersededVoice === state.supersededVoice
            ? state
            : { ...state, supersededVoice },
        submit: null,
        superseded: null,
        dropped: "superseded",
      };
    }
    if (
      state.supersededVoice &&
      sameBufferedVoice(state.supersededVoice, { text, itemId: event.itemId })
    ) {
      // The one late final for the replaced utterance. Its item id (when the
      // transport supplies one) is retained so replays never commit; the
      // text-only identity is one-shot so a later real repeat can submit.
      const supersededItemIds =
        event.itemId && !state.supersededItemIds.includes(event.itemId)
          ? [...state.supersededItemIds, event.itemId]
          : state.supersededItemIds;
      return {
        state: { ...state, supersededVoice: null, supersededItemIds },
        submit: null,
        superseded: null,
        dropped: "superseded",
      };
    }
    if (event.itemId && state.submittedItemIds.includes(event.itemId)) {
      return { state, submit: null, superseded: null, dropped: "replayed" };
    }
    if (!event.itemId && state.pendingVoice?.text === text) {
      return { state, submit: null, superseded: null, dropped: "replayed" };
    }
    const submittedItemIds = event.itemId
      ? [...state.submittedItemIds, event.itemId]
      : state.submittedItemIds;
    return {
      state: {
        ...state,
        submittedItemIds,
        pendingVoice: { text, itemId: event.itemId },
      },
      submit: { text, source: "voice" },
      superseded: null,
      dropped: null,
    };
  }

  if (event.type === "typed") {
    const text = event.text.trim();
    if (!text) {
      return { state, submit: null, superseded: null, dropped: null };
    }
    const buffered = event.buffered ?? null;
    const superseded =
      buffered && buffered.text.trim()
        ? { text: buffered.text.trim(), itemId: buffered.itemId }
        : null;
    const supersededItemIds =
      superseded?.itemId && !state.supersededItemIds.includes(superseded.itemId)
        ? [...state.supersededItemIds, superseded.itemId]
        : state.supersededItemIds;
    return {
      state: {
        ...state,
        supersededVoice: superseded ?? state.supersededVoice,
        supersededItemIds,
      },
      submit: { text, source: "typed" },
      superseded,
      dropped: null,
    };
  }

  // The adapter emits turnCommitted in order, so any older pending voice is no
  // longer awaiting this event once a turn commits. Supersession is retained: a
  // matching text can be the typed answer itself, and a superseded item id must
  // stay suppressed for the room lifetime. A committed item id is retained so a
  // later caption for it (hydrated history) never submits again.
  const committedItemIds =
    event.id && !state.committedItemIds.includes(event.id)
      ? [...state.committedItemIds, event.id]
      : state.committedItemIds;
  return {
    state: { ...state, pendingVoice: null, committedItemIds },
    submit: null,
    superseded: null,
    dropped: null,
  };
}

/* -------------------------------------------------------------------------- */
/* Pure transcript helpers                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A committed answer is a final candidate line. The submission id (when known)
 * is the line identity: a replay updates the same line instead of appending a
 * second unkeyed copy, while a genuine repeat with a new id stays distinct.
 */
export function committedCandidateLine(event: {
  text: string;
  id?: string;
}): ConversationLine | null {
  const text = event.text.trim();
  if (!text) return null;
  return event.id === undefined
    ? { speaker: "candidate", text, final: true }
    : { speaker: "candidate", text, final: true, itemId: event.id };
}

export function upsertConversationLine(
  lines: readonly ConversationLine[],
  line: ConversationLine,
): ConversationLine[] {
  if (line.itemId) {
    const index = lines.findIndex((entry) => entry.itemId === line.itemId);
    if (index >= 0) {
      const next = lines.slice();
      next[index] = line;
      return next;
    }
  }
  return [...lines, line];
}

/**
 * A provider retraction removes one line by identity and never restores an
 * older caption in its place. The active candidate caption is cleared only when
 * the retracted item is the caption currently on screen.
 */
export function applyRetract(
  state: {
    lines: readonly ConversationLine[];
    activeCandidateItemId: string | null;
  },
  event: { speaker: ConversationLine["speaker"]; itemId: string },
): {
  lines: ConversationLine[];
  activeCandidateItemId: string | null;
  clearedActiveCaption: boolean;
} {
  const clearedActiveCaption =
    event.speaker === "candidate" &&
    state.activeCandidateItemId === event.itemId;
  return {
    lines: state.lines.filter(
      (line) => line.itemId !== event.itemId || line.speaker !== event.speaker,
    ),
    activeCandidateItemId: clearedActiveCaption
      ? null
      : state.activeCandidateItemId,
    clearedActiveCaption,
  };
}

export interface CandidateCaptionView {
  text: string;
  itemId: string | null;
}

export interface FinalCaptionView extends CandidateCaptionView {
  /** The final owns the caption that is on screen. */
  active: boolean;
}

/**
 * The worker holds a candidate final briefly before publishing it. A newer
 * utterance can therefore start (and stream a partial) while that final is
 * still held, so the released final may be older than the caption the candidate
 * is watching. Identity decides ownership when both sides have an item id; a
 * final normally extends the visible partial when they do not.
 */
function finalOwnsCaption(input: {
  active: CandidateCaptionView;
  final: { text: string; itemId?: string };
}): boolean {
  const activeText = input.active.text.trim();
  if (!activeText) return true;
  const finalText = input.final.text.trim();
  if (input.active.itemId && input.final.itemId) {
    return input.active.itemId === input.final.itemId;
  }
  if (activeText === finalText) return true;
  // A partial that the final extends is the same utterance. A partial that the
  // final does not extend is from a newer utterance and must stay visible.
  return finalText.startsWith(activeText);
}

export function captionAfterFinal(input: {
  active: CandidateCaptionView;
  final: { text: string; itemId?: string };
}): FinalCaptionView {
  if (!finalOwnsCaption(input)) {
    return { text: input.active.text, itemId: input.active.itemId, active: false };
  }
  return {
    text: input.final.text,
    itemId: input.final.itemId ?? null,
    active: true,
  };
}

/**
 * A dropped final clears the caption only when that final owned it. A held
 * final dropped after a newer partial must leave the newer caption untouched.
 */
export function captionAfterDroppedFinal(final: FinalCaptionView): {
  text: string;
  itemId: string | null;
  clear: boolean;
} {
  if (!final.active) {
    return { text: final.text, itemId: final.itemId, clear: false };
  }
  return { text: "", itemId: null, clear: true };
}

/**
 * A committed turn clears the caption on screen only when it is that caption's
 * utterance. A held final A can commit after a newer partial B is already
 * displayed; when both are keyed, equal words are not proof of identity, and
 * clearing B would also drop B's discard target. Identity therefore decides
 * whenever both sides have an item id, with text as the fallback for an
 * unkeyed caption or turn. The committed turn still clears the caption when it
 * is the active one, so the ordinary path is unchanged.
 */
export function captionAfterTurnCommitted(input: {
  active: CandidateCaptionView;
  committed: { text: string; itemId?: string };
}): { text: string; itemId: string | null; clear: boolean } {
  const activeText = input.active.text.trim();
  if (!activeText) {
    return { text: input.active.text, itemId: input.active.itemId, clear: false };
  }
  const owned =
    input.active.itemId && input.committed.itemId
      ? input.active.itemId === input.committed.itemId
      : activeText === input.committed.text.trim();
  if (!owned) {
    return { text: input.active.text, itemId: input.active.itemId, clear: false };
  }
  return { text: "", itemId: null, clear: true };
}

/**
 * A composed commit carries the submission's idempotency key, not the caption
 * item id, so the id comparison above can never match there. The hook records
 * the caption it submitted for a voice answer, and the commit clears the
 * screen only when that exact caption is still the one on display. A newer
 * partial keeps its own line and is never wiped by an earlier answer.
 */
export function ownsSubmittedCaption(input: {
  active: CandidateCaptionView;
  submitted: { text: string; itemId: string | null } | null;
}): boolean {
  const submitted = input.submitted;
  if (!submitted) return false;
  const activeText = input.active.text.trim();
  if (!activeText) return false;
  if (input.active.itemId && submitted.itemId) {
    return input.active.itemId === submitted.itemId;
  }
  return activeText === submitted.text.trim();
}

/* -------------------------------------------------------------------------- */
/* Pure completion helpers                                                     */
/* -------------------------------------------------------------------------- */

export type CompletionPhase = "idle" | "running" | "complete" | "failed";

export type CompletionOutcome =
  | { ok: true }
  | { ok: false; step: "complete" | "close"; error: unknown };

/**
 * Persist first, then close. The closing must never be spoken for a save that
 * failed, and a rejected save is a completion failure, not a done state.
 */
export async function completeThenClose(steps: {
  complete: () => Promise<void>;
  close: () => Promise<void>;
}): Promise<CompletionOutcome> {
  try {
    await steps.complete();
  } catch (error) {
    return { ok: false, step: "complete", error };
  }
  try {
    await steps.close();
  } catch (error) {
    return { ok: false, step: "close", error };
  }
  return { ok: true };
}

/**
 * `done` is an adapter claim about the transport, not proof that persistence
 * succeeded. Only a completed save may surface the done status; a failed one
 * stays an error with a retry action.
 */
export function statusAfterCompletion(input: {
  adapterStatus: ConversationStatus;
  completion: CompletionPhase;
  adapterDone: boolean;
}): ConversationStatus {
  if (input.completion === "failed") return "error";
  if (input.completion === "complete") return "done";
  if (input.completion === "running") return "finishing";
  if (input.adapterDone) return "finishing";
  return input.adapterStatus;
}

/**
 * Completion ends the call, so provider capture must stop before the save
 * starts. `stopCapture` is the stop-only operation: unlike mute it never posts
 * or retries a turn, so nothing can land after completion has begun. A
 * capture-stop failure must not block the save, and capture stays stopped if the
 * save later fails and the user retries.
 *
 * The wait is bounded. An empty-caption mute runs its upload inside
 * `setMic(false)`, and the adapter queues `stopCapture` behind that upload with
 * no timeout of its own. Waiting on it would let an unbounded upload hold the
 * save, so completion releases capture without waiting for that upload to end.
 */
export const COMPLETION_RELEASE_TIMEOUT_MS = 2000;

export interface CaptureReleaseOptions {
  timeoutMs?: number;
  scheduleTimeout?: (ms: number) => Promise<unknown>;
  /**
   * A typed answer's discard may still be restarting capture. `micOn` is then
   * honestly false, but capture is not: the stop is queued behind the discard
   * so it cannot be reopened after completion has run.
   */
  pendingRestart?: Promise<unknown> | null;
  /**
   * A `setMic(true)` that is still waiting for permission or provider startup.
   * It has not flipped `micOn` yet, but the provider session it opens starts
   * after the save if nothing stops it, so completion must queue its stop
   * behind this enable as well.
   */
  pendingEnable?: Promise<unknown> | null;
}

export async function releaseCaptureForCompletion(
  adapter: Pick<ConversationAdapter, "stopCapture">,
  micOn: boolean,
  options: CaptureReleaseOptions = {},
): Promise<void> {
  const pending = [options.pendingRestart, options.pendingEnable].filter(
    (entry): entry is Promise<unknown> => entry !== null && entry !== undefined,
  );
  if (!micOn && pending.length === 0) return;
  // One pending operation is waited on directly, so the stop is still queued
  // behind it with the same single hop as before. Several must all settle first;
  // a rejection of either still leads to the stop below.
  const wait: Promise<unknown> | null =
    pending.length === 0
      ? null
      : pending.length === 1
        ? pending[0]
        : Promise.all(
            pending.map((entry) =>
              entry.then(
                () => undefined,
                () => undefined,
              ),
            ),
          );
  const timeoutMs = options.timeoutMs ?? COMPLETION_RELEASE_TIMEOUT_MS;
  const scheduleTimeout =
    options.scheduleTimeout ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  // A stop that rejects after the deadline must not become an unhandled
  // rejection; the save has already stopped caring about it. A failed discard
  // still needs the stop: it is the only thing that may leave capture open.
  let stopped: Promise<void>;
  try {
    // A pending enable or restart settles either way; the stop runs in both
    // cases because a rejected enable may still have opened a provider session.
    stopped = wait
      ? wait
          .then(
            () => adapter.stopCapture(),
            () => adapter.stopCapture(),
          )
          .then(
            () => undefined,
            () => undefined,
          )
      : Promise.resolve(adapter.stopCapture()).then(
          () => undefined,
          () => undefined,
        );
  } catch {
    return;
  }
  try {
    await Promise.race([stopped, scheduleTimeout(timeoutMs)]);
  } catch {
    /* A best-effort capture stop must never block saving the interview. */
  }
}

/**
 * Drop the utterance a typed answer replaced at the moment the typed answer
 * supersedes it. The adapter keeps capture open, so speech the candidate starts
 * after typing is a new answer that the next mute still submits.
 *
 * The adapter reports whether capture is listening again. That result, never an
 * error code, decides the microphone state: a transport can fail with any code
 * (or a new one) while re-opening capture. The failure is returned rather than
 * thrown so the caller can surface it without losing the typed answer, and the
 * typed submission never waits on the restart result.
 *
 * The hook decides which caption is on screen (a held final can be replaced by
 * a newer partial), so it passes that utterance's item id. The adapter must
 * discard what the candidate is looking at, not its own notion of "latest". A
 * line without an id is discarded through the adapter's fallback.
 */
export interface DiscardSupersededOutcome {
  error: unknown | null;
  resumed: boolean;
}

export async function discardSupersededAnswer(input: {
  superseded: VoiceAnswer | null;
  discardSpoken: (itemId?: string) => Promise<DiscardResult>;
}): Promise<DiscardSupersededOutcome> {
  if (!input.superseded) return { error: null, resumed: false };
  try {
    const { itemId } = input.superseded;
    const result =
      itemId === undefined
        ? await input.discardSpoken()
        : await input.discardSpoken(itemId);
    return { error: null, resumed: result.resumed };
  } catch (cause) {
    return { error: cause, resumed: false };
  }
}

/**
 * A retry after a failed flush must release provider capture and resend the
 * answer that flush still owes. Both steps are attempted: a stop failure must
 * not strand the answer, and a resend failure must not leave capture open.
 */
export async function stopCaptureAndResend(input: {
  stopCapture: () => Promise<void>;
  resend: () => Promise<void>;
}): Promise<{ stopError: unknown | null; resendError: unknown | null }> {
  let stopError: unknown | null = null;
  try {
    await input.stopCapture();
  } catch (cause) {
    stopError = cause;
  }
  let resendError: unknown | null = null;
  try {
    await input.resend();
  } catch (cause) {
    resendError = cause;
  }
  return { stopError, resendError };
}

/**
 * A failed mute flush keeps the provider capture and the answer the adapter
 * still owns. The retry is therefore another flush, never a caption
 * resubmission: the adapter replays the finalized answer under its original
 * identity, or finalizes the retained tail again. Capture is released only
 * after the flush succeeds, so a failed upload cannot discard that audio.
 */
export interface VoiceFlushReleaseOutcome {
  flushError: unknown | null;
  stopError: unknown | null;
}

export async function flushThenReleaseCapture(input: {
  flushSpoken: () => Promise<void>;
  stopCapture: () => Promise<void>;
}): Promise<VoiceFlushReleaseOutcome> {
  let flushError: unknown | null = null;
  try {
    await input.flushSpoken();
  } catch (cause) {
    flushError = cause;
  }
  // The adapter still holds the answer; stopCapture would drop the trailing
  // recording, so it is never called for a flush that failed.
  if (flushError !== null) return { flushError, stopError: null };

  let stopError: unknown | null = null;
  try {
    await input.stopCapture();
  } catch (cause) {
    stopError = cause;
  }
  return { flushError: null, stopError };
}

/**
 * The only retry that may follow a failed mute flush. A failed flush asks for
 * another flush; a flush that already succeeded but could not release capture
 * asks for a stop-only release. The second case must never resubmit, or a later
 * retry stores the same answer twice.
 */
export function nextVoiceRetry(
  outcome: VoiceFlushReleaseOutcome,
): "flush" | "release" | null {
  if (outcome.flushError !== null) return "flush";
  if (outcome.stopError !== null) return "release";
  return null;
}

/**
 * A rejected flush during completion keeps the room open on its retained
 * answer. The composed adapter latched `readyToFinish` when it asked to finish,
 * so only the hook can resume the save once the retry gets that answer through.
 * Ordinary voice retries resume nothing.
 */
export function shouldResumeInterruptedCompletion(input: {
  interrupted: boolean;
  retry: "flush" | "release" | null;
}): boolean {
  return input.interrupted && input.retry === null;
}

/**
 * A failed discard may only report itself when no retry is active. Overwriting
 * an active typed-answer retry would hide the answer the candidate still needs
 * to resend. A discard failure alone never offers a typed retry.
 */
export interface DiscardFailureDecision {
  action: "keep" | "report";
  error: string | null;
  retryable: boolean;
}

export function discardFailureState(input: {
  activeRetry: boolean;
  message: string;
}): DiscardFailureDecision {
  if (input.activeRetry) {
    return { action: "keep", error: null, retryable: true };
  }
  return { action: "report", error: input.message, retryable: false };
}

/**
 * The view state while `adapter.discardSpoken()` restarts the relay. Capture is
 * genuinely not listening during the restart, so the microphone is reported as
 * off but busy (the shell renders that as "starting"), never as on. The busy
 * flag clears only when the restart settles; the microphone returns on only
 * when capture resumed.
 */
export type MicRestartOutcome = "pending" | "resumed" | "failed";

export function micStateAfterRestart(input: {
  micWasOn: boolean;
  outcome: MicRestartOutcome;
}): { micOn: boolean; micBusy: boolean } {
  if (!input.micWasOn) return { micOn: false, micBusy: false };
  if (input.outcome === "pending") return { micOn: false, micBusy: true };
  if (input.outcome === "resumed") return { micOn: true, micBusy: false };
  return { micOn: false, micBusy: false };
}

/**
 * A discard may own the microphone only when it is the operation that restarted
 * capture. A mute that is still settling owns the microphone even though the
 * microphone ref still reads on: restoring mic-on when the discard resolves
 * would contradict the mute the candidate already asked for. Realtime discard
 * only sends a packet, so it never needs to restore anything; a composed
 * discard that restarted capture still reports mic-on after it resumes.
 */
export function discardOwnsRestart(input: {
  micOn: boolean;
  mutePending: boolean;
}): boolean {
  return input.micOn && !input.mutePending;
}

export type DiscardRestartDecision =
  | { kind: "none" }
  | { kind: "terminal" }
  | { kind: "restore"; micOn: boolean; micBusy: boolean };

/**
 * Who owns the microphone when a typed answer's discard settles. A mute that
 * was already pending when the answer was submitted still owns it even if its
 * marker has since been cleared: neither a resumed nor a failed discard may
 * touch it. Only a discard that owns the restart may restore mic-on, and only
 * that one performs the terminal capture cleanup on failure.
 */
export function discardRestartDecision(input: {
  micWasOn: boolean;
  muteOwnedAtSubmit: boolean;
  mutePending: boolean;
  outcome: MicRestartOutcome;
  roomActive: boolean;
}): DiscardRestartDecision {
  if (!input.micWasOn) return { kind: "none" };
  const owns = discardOwnsRestart({
    micOn: true,
    mutePending: input.muteOwnedAtSubmit || input.mutePending,
  });
  if (!owns) return { kind: "none" };
  if (input.outcome === "failed") return { kind: "terminal" };
  if (!input.roomActive) return { kind: "none" };
  const resumed = micStateAfterRestart({ micWasOn: true, outcome: "resumed" });
  return { kind: "restore", ...resumed };
}

/**
 * Only the mute that set the pending marker may clear it. A superseded mute
 * settles later too; clearing a marker it no longer owns would let an
 * overlapping discard show the microphone on after the candidate muted.
 */
export function muteAfterSettle(input: {
  ownerEpoch: number | null;
  settlingEpoch: number;
}): { ownerEpoch: number | null; pending: boolean } {
  if (input.ownerEpoch === null) {
    return { ownerEpoch: null, pending: false };
  }
  if (input.ownerEpoch === input.settlingEpoch) {
    return { ownerEpoch: null, pending: false };
  }
  return { ownerEpoch: input.ownerEpoch, pending: true };
}

/**
 * A terminal discard restart leaves no capture listening. The independent level
 * monitor captured its own stream through `getUserMedia`, so it must be stopped
 * as well and its sample state cleared; otherwise it keeps reporting activity
 * for a microphone the room already reports as off.
 */
export function micViewAfterRestartFailure(): {
  micOn: false;
  micBusy: false;
  micLevel: 0;
  isUserSpeaking: false;
} {
  return { micOn: false, micBusy: false, micLevel: 0, isUserSpeaking: false };
}

/**
 * The microphone while the release-only Retry waits for `adapter.stopCapture()`.
 * A failed mute flush left the provider session retained, and completion may be
 * waiting to resume on the same release. The retry therefore owns the
 * microphone for its whole wait: it reports busy (the shell disables the control
 * and renders "starting") so a tap cannot enter `startMic()` and queue
 * `setMic(true)` behind the stop. Reporting it on would claim capture is
 * listening while the stop is still in flight, and reporting it idle would let
 * that tap turn the microphone on behind completion's back.
 *
 * Ownership is released on both outcomes: a resolved stop leaves the microphone
 * off and idle, and a rejected stop leaves it off with the release retry
 * visible. Neither outcome reports capture as listening, because a rejected stop
 * does not prove the relay was released.
 */
export type CaptureReleasePhase = "pending" | "released" | "failed";

export function micDuringCaptureRelease(phase: CaptureReleasePhase): {
  micOn: false;
  micBusy: boolean;
} {
  return { micOn: false, micBusy: phase === "pending" };
}

/**
 * Whether a microphone tap may act. Every operation that owns the microphone (a
 * mute, a discard restart, a completion release and the release-only Retry)
 * holds the busy flag for as long as it owns it, so the control stays inert
 * until that operation settles. A finishing or closed room is inert as well.
 *
 * The release retry depends on this: without the busy flag a tap would run
 * `startMic()` while the adapter is still stopping capture. A capture that tap
 * opens can outlive the release, so completion reads the microphone as off and
 * skips its own stop, and the stale `setMic(false)` cleanup can upload speech
 * captured after the save began.
 */
export function micTapAllowed(input: {
  micBusy: boolean;
  roomClosed: boolean;
  persisted: boolean;
  completionRunning: boolean;
  completionFailed: boolean;
}): boolean {
  return (
    !input.micBusy &&
    !input.roomClosed &&
    !input.persisted &&
    !input.completionRunning &&
    !input.completionFailed
  );
}

/**
 * What tapping the microphone control means. A microphone that is off while a
 * voice answer is still owed (a refused finalize keeps the recording, a refused
 * submission keeps the finalized text) must not call setMic(true) first: the
 * adapter may still hold a finalized, no-longer-forwarding session, so that
 * would show a live microphone that hears nothing. The tap therefore retries
 * the retained answer through flushSpoken with its original identity, releases
 * the session once that succeeds, and only then opens a fresh capture.
 */
export type MicTapAction = "stop" | "resumeVoice" | "start";

export function micTapAction(input: {
  micOn: boolean;
  voiceRetryPending: boolean;
}): MicTapAction {
  if (input.micOn) return "stop";
  return input.voiceRetryPending ? "resumeVoice" : "start";
}

/**
 * A voice retry may settle after completion has started saving. If that save
 * failed while the release was settling, the failure owns the retry slot; the
 * retiring voice retry must not clear its action, error or retry visibility.
 * Only an empty slot may be cleared.
 */
export function voiceRetrySettled(input: {
  failureRecorded: boolean;
}): { clearFailure: boolean; clearError: boolean } {
  const clear = !input.failureRecorded;
  return { clearFailure: clear, clearError: clear };
}

/** Browser-side bound for waiting on a mute flush before saving. */
export const COMPLETION_FLUSH_TIMEOUT_MS = 8000;

export type CompletionFlushOutcome =
  | "idle"
  | "settled"
  | "rejected"
  | "timeout";

/**
 * Completion waits for a mute flush that is still in flight so the saved
 * interview includes its last voice answer. The wait is bounded: a provider
 * that never settles must not hold the save forever. Trade-off, documented by
 * choice: on timeout the save proceeds and refusing a turn that lands after
 * completion stays the adapter's responsibility (it already owns the closed
 * flag). Waiting is preferred to aborting, because an aborted flush would drop
 * the one answer the candidate just spoke.
 *
 * A rejection before the deadline is different from a timeout: the provider
 * refused the answer, so the room stays open and its retained-answer retry is
 * the only way to save that answer. Treating it as settled would save without
 * it and advance the microphone epoch past the mute that could still retry it.
 */
export async function settleInFlightFlush<T>(input: {
  inFlight: Promise<T> | null;
  timeoutMs: number;
  scheduleTimeout: (ms: number) => Promise<unknown>;
}): Promise<CompletionFlushOutcome> {
  if (!input.inFlight) return "idle";
  const settled = input.inFlight.then(
    () => "settled" as const,
    () => "rejected" as const,
  );
  const timeout = input.scheduleTimeout(input.timeoutMs).then(
    () => "timeout" as const,
  );
  return Promise.race([settled, timeout]);
}

export interface CompletionFlushDecision {
  /** Persist now. Only a settled flush or a genuine timeout may save. */
  save: boolean;
  /** Keep the room open with the retained-answer retry. */
  retainAnswer: boolean;
  /**
   * The timed-out flush may still settle. Its late turn must not reach the
   * room: the plan was read for the save before that turn existed, so showing
   * it as committed would claim a saved answer the plan does not contain.
   */
  fence: boolean;
}

export function completionAfterFlushWait(
  outcome: CompletionFlushOutcome,
): CompletionFlushDecision {
  if (outcome === "rejected") {
    return { save: false, retainAnswer: true, fence: false };
  }
  return { save: true, retainAnswer: false, fence: outcome === "timeout" };
}

/**
 * Once completion has given up on a mute flush, the flush is fenced: a turn it
 * later settles with must not be applied. Only candidate transcript output is
 * dropped. Interviewer output and lifecycle events still reach the room, so the
 * closing line and a failed save remain visible.
 */
export function allowsFencedEvent(
  fenced: boolean,
  event: {
    type: ConversationEvent["type"];
    speaker?: ConversationLine["speaker"];
  },
): boolean {
  if (!fenced) return true;
  if (event.type === "turnCommitted") return false;
  if (event.type === "caption") return event.speaker !== "candidate";
  if (event.type === "retract") return event.speaker !== "candidate";
  return true;
}

/**
 * Decide the next microphone action. Muting is the submit gesture: it flushes
 * the buffered caption (when there is one) and then stops capture. A typed
 * answer arms nothing here; it drops only the utterance it replaced through
 * `discardSpoken`, so speech that follows typing still submits on the next mute.
 */
export function nextMicAction(input: {
  micOn: boolean;
  bufferedCaption: string;
}): { kind: "start" | "stop"; flush: boolean } {
  if (!input.micOn) return { kind: "start", flush: false };
  return {
    kind: "stop",
    flush: input.bufferedCaption.trim().length > 0,
  };
}

export interface StartGate<Adapter> {
  readonly adapter: Adapter;
  /** Start once and reuse the in-flight or settled attempt. */
  ensure: () => Promise<void>;
  /**
   * Start a fresh attempt after a settled (successful or failed) one, but reuse
   * an in-flight attempt so two retries can never race two adapter.start calls.
   */
  retry: () => Promise<void>;
}

/**
 * Single-flight startup with an explicit retry. A successful connect that later
 * drops must be retried with a real call to `adapter.start()`, while a retry
 * clicked during the first attempt must join that attempt instead of opening a
 * second connection.
 */
export function createStartGate<Adapter>(input: {
  adapter: Adapter;
  start: () => Promise<void>;
  onFailure: (cause: unknown) => void;
}): StartGate<Adapter> {
  interface Attempt {
    promise: Promise<void>;
    settled: boolean;
  }

  let current: Attempt | null = null;

  const begin = (): Promise<void> => {
    if (current) return current.promise;
    const attempt: Attempt = { promise: Promise.resolve(), settled: false };
    current = attempt;
    attempt.promise = (async () => {
      try {
        await input.start();
      } catch (cause) {
        // A failed attempt is not a usable cache entry; the next call retries.
        if (current === attempt) current = null;
        input.onFailure(cause);
      } finally {
        attempt.settled = true;
      }
    })();
    return attempt.promise;
  };

  return {
    adapter: input.adapter,
    ensure: begin,
    retry: () => {
      if (current && !current.settled) return current.promise;
      current = null;
      return begin();
    },
  };
}

/**
 * A queued answer is dispatched only while the room still owns it: the same
 * adapter generation, no completion in progress, and not superseded by a later
 * typed answer. Every input can change while an earlier turn is in flight, so
 * the queue re-checks this immediately before calling the adapter.
 */
export function shouldDispatchCommit(input: {
  mounted: boolean;
  generation: number;
  currentGeneration: number;
  adapterOwned: boolean;
  completing: boolean;
  closed: boolean;
  persisted: boolean;
  voiceSuperseded: boolean;
}): boolean {
  if (!input.mounted || !input.adapterOwned) return false;
  if (input.generation !== input.currentGeneration) return false;
  if (input.completing || input.closed || input.persisted) return false;
  return !input.voiceSuperseded;
}

/* -------------------------------------------------------------------------- */
/* Browser microphone level monitor                                            */
/* -------------------------------------------------------------------------- */

type MicAudioContextCtor = typeof AudioContext;

function resolveMicAudioContextCtor(): MicAudioContextCtor | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: MicAudioContextCtor }).webkitAudioContext
  );
}

function createMicAudioContext(): AudioContext | null {
  const AudioContextCtor = resolveMicAudioContextCtor();
  if (!AudioContextCtor) return null;
  try {
    const ctx = new AudioContextCtor();
    void ctx.resume().catch(() => undefined);
    return ctx;
  } catch {
    return null;
  }
}

function closeMicAudioContext(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    void ctx.close().catch(() => undefined);
  } catch {
    /* already closed by the browser */
  }
}

function requestLevelStream(): Promise<MediaStream> | null {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return null;
  }
  try {
    return navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    return null;
  }
}

/** Measurement only: no audio is routed to the speakers and no recorder exists. */
function startAnalyserMonitor(
  ctx: AudioContext,
  stream: MediaStream,
  onSample: (sample: { rms: number; speaking: boolean }) => void,
): () => void {
  void ctx.resume().catch(() => undefined);
  let source: MediaStreamAudioSourceNode;
  let analyser: AnalyserNode;
  try {
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
  } catch {
    closeMicAudioContext(ctx);
    stream.getTracks().forEach((track) => track.stop());
    return () => undefined;
  }
  analyser.fftSize = 512;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const gate = createMicSpeakingGate();
  let stopped = false;
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    const rms = computeMicRms(samples);
    onSample({ rms, speaking: gate.push(rms, Date.now()) });
  }, MIC_LEVEL_SAMPLE_MS);
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try {
      source.disconnect();
      analyser.disconnect();
    } catch {
      /* already disconnected by the browser */
    }
    stream.getTracks().forEach((track) => track.stop());
    closeMicAudioContext(ctx);
    onSample({ rms: 0, speaking: false });
  };
}

function messageFrom(cause: unknown, fallback: string): string {
  if (cause instanceof Error) {
    const message = cause.message.trim();
    if (message) return message;
  }
  return fallback;
}

/* -------------------------------------------------------------------------- */
/* Retry bookkeeping                                                           */
/* -------------------------------------------------------------------------- */

export type RetryAction =
  | { type: "start" }
  | { type: "commit"; text: string; source: TurnSource; identity?: VoiceAnswer }
  | { type: "flush" }
  | { type: "setMic"; on: boolean }
  | { type: "voice" }
  | { type: "releaseCapture" }
  | { type: "complete" }
  | { type: "finish" };

/**
 * A commit that was accepted must not stay available to a later generic retry:
 * a capture failure after a successful commit would otherwise replay the
 * answer and store it twice. Only the action that is still the current one is
 * cleared; a newer action recorded while the commit was in flight survives.
 */
export function lastActionAfterCommit(input: {
  lastAction: RetryAction | null;
  committed: RetryAction;
  succeeded: boolean;
}): RetryAction | null {
  if (!input.succeeded) return input.lastAction;
  return input.lastAction === input.committed ? null : input.lastAction;
}

/**
 * Codes a composed transport reports when its capture pipeline is gone, so the
 * adapter discards the handle and only a fresh capture can record again:
 * `capture_failed` is the interviewer PCM uploader, `bridge_failed` its SSE
 * bridge, and `mic_failed` the planner capture runtime. A window that merely
 * failed to transcribe keeps a live handle and reports a provider or network
 * code instead, so it must still resend the answer.
 */
const CAPTURE_DEAD_CODES = new Set([
  "capture_failed",
  "bridge_failed",
  "mic_failed",
]);

/**
 * Does this adapter error mean the provider capture itself is gone? The
 * composed adapter invalidates its handle for these codes: it holds no
 * recording to retry, so a retry must open capture again. A transcription
 * failure keeps a live handle and reports a provider or network code instead.
 * A failed startup is a room problem, not a dead capture.
 */
export function captureDeadAfterError(input: {
  retryable: boolean;
  startupFailed: boolean;
  errorCode: string;
}): boolean {
  return (
    input.retryable &&
    !input.startupFailed &&
    CAPTURE_DEAD_CODES.has(input.errorCode)
  );
}

/**
 * Which action a retryable adapter error may replay. A capture death is
 * recovered by opening capture again, never by resubmitting the last committed
 * answer: the answer never reached the provider, so there is nothing to resend.
 * Startup failures restart the call; anything else replays the action that is
 * still in flight.
 */
export function retryActionAfterAdapterError(input: {
  retryable: boolean;
  startupFailed: boolean;
  errorCode: string;
  lastAction: RetryAction | null;
}): RetryAction | null {
  if (!input.retryable) return null;
  if (input.startupFailed) return { type: "start" };
  if (captureDeadAfterError(input)) {
    return { type: "setMic", on: true };
  }
  return input.lastAction;
}

/**
 * The error code a rejection carries. A transport error exposes `code`
 * directly; the composed adapter rethrows a sanitized failure with the same
 * code under `info`. Both shapes are read, because the hook only sees the
 * rejection and must not depend on an adapter class.
 */
function adapterErrorCode(cause: unknown): string | null {
  if (typeof cause !== "object" || cause === null) return null;
  const direct = (cause as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const info = (cause as { info?: unknown }).info;
  if (typeof info === "object" && info !== null) {
    const nested = (info as { code?: unknown }).code;
    if (typeof nested === "string") return nested;
  }
  return null;
}

/**
 * The realtime adapter rejects a typed commit that its room already closed.
 * That is not a submission failure: the disconnect error is the real cause, and
 * no retry can reach a dead room. Match the code, never the adapter class.
 */
export function isTurnCancelled(cause: unknown): boolean {
  return adapterErrorCode(cause) === "turn_cancelled";
}

/**
 * The server refused an answer for an assessment unit the interview has already
 * left. It is a definitive decision: the answer can never be stored.
 */
export function isStaleAnswer(cause: unknown): boolean {
  return adapterErrorCode(cause) === "stale_answer";
}

/**
 * What a failed mute flush leaves for the candidate. A transient rejection
 * keeps the adapter's retained answer, so Retry must flush it again under the
 * same identity. A `stale_answer` rejection is different: the adapter cleared
 * the retained answer because it can never be saved, so offering Retry would
 * resubmit an answer the adapter no longer holds. That case reports the loss and
 * releases capture instead.
 */
export interface MuteFlushFailure {
  /** The action to retry, or null when there is no answer left to resend. */
  action: RetryAction | null;
  retryable: boolean;
  message: string;
}

export function muteFlushFailure(cause: unknown): MuteFlushFailure {
  if (isStaleAnswer(cause)) {
    return {
      action: null,
      retryable: false,
      message: "Your answer was not saved because the interview has moved on.",
    };
  }
  return {
    action: { type: "voice" },
    retryable: true,
    message: messageFrom(cause, "Your answer could not be sent."),
  };
}

/**
 * What a rejected commit may do to the room. A cancelled turn restores the
 * candidate's draft but never installs a retry or replaces the visible error;
 * an ordinary rejection keeps the existing restore-and-retry behaviour.
 */
export function commitRejectionEffect(input: {
  source: TurnSource;
  cancelled: boolean;
}): {
  restoreTypedDraft: boolean;
  restoreCaption: boolean;
  installRetry: boolean;
} {
  if (input.cancelled) {
    return {
      restoreTypedDraft: input.source === "typed",
      restoreCaption: false,
      installRetry: false,
    };
  }
  return {
    restoreTypedDraft: input.source === "typed",
    restoreCaption: input.source === "voice",
    installRetry: true,
  };
}

interface RoomState {
  adapterStatus: ConversationStatus;
  completion: CompletionPhase;
  adapterDone: boolean;
  error: string | null;
  retryable: boolean;
  rejoinRequired: boolean;
  lines: ConversationLine[];
  candidateCaption: string;
  isAgentSpeaking: boolean;
  isUserSpeaking: boolean;
  micLevel: number;
  micOn: boolean;
  micBusy: boolean;
  typedDraft: string;
  overlayOpen: boolean;
}

const INITIAL_STATE: RoomState = {
  adapterStatus: "idle",
  completion: "idle",
  adapterDone: false,
  error: null,
  retryable: false,
  rejoinRequired: false,
  lines: [],
  candidateCaption: "",
  isAgentSpeaking: false,
  isUserSpeaking: false,
  micLevel: 0,
  micOn: false,
  micBusy: false,
  typedDraft: "",
  overlayOpen: false,
};

/* -------------------------------------------------------------------------- */
/* Hook                                                                        */
/* -------------------------------------------------------------------------- */

export function useConversationRoom({
  adapter,
  script,
  candidateName,
}: {
  adapter: ConversationAdapter;
  script: ConversationScript;
  candidateName: string | null;
}): ConversationRoomView {
  const [view, setView] = useState<RoomState>(INITIAL_STATE);

  const mountedRef = useRef(false);
  const viewRef = useRef<RoomState>(INITIAL_STATE);
  const typedDraftRef = useRef("");
  const speakingRef = useRef(false);
  const micOnRef = useRef(false);
  const micBusyRef = useRef(false);
  const micEpochRef = useRef(0);
  // A `setMic(true)` that has not settled yet. Completion must stop the capture
  // it opens even though `micOnRef` still reads off.
  const micEnableRef = useRef<Promise<void> | null>(null);
  const levelStopRef = useRef<(() => void) | null>(null);
  const levelCtxRef = useRef<AudioContext | null>(null);
  const pendingDisposesRef = useRef<
    Array<{ adapter: ConversationAdapter; token: object }>
  >([]);
  const startGateRef = useRef<StartGate<ConversationAdapter> | null>(null);
  const activeAdapterRef = useRef<ConversationAdapter | null>(null);
  const adapterGenerationRef = useRef(0);
  const commitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const commitOrderRef = useRef<CommitOrderState>(EMPTY_COMMIT_ORDER);
  const captionItemIdRef = useRef<string | null>(null);
  /**
   * The caption a voice answer was submitted from. The composed adapter commits
   * with its submission key, so the commit clears the screen by this identity
   * instead of the id on the event.
   */
  const submittedCaptionRef = useRef<{
    text: string;
    itemId: string | null;
  } | null>(null);
  const lastActionRef = useRef<RetryAction | null>(null);
  const failedActionRef = useRef<RetryAction | null>(null);
  // The flush a mute (or its retry) is still waiting on. Completion waits for
  // it (bounded) so the last voice answer cannot miss the save.
  const flushInFlightRef = useRef<Promise<unknown> | null>(null);
  // A mute owns the microphone until it settles. A discard that overlaps it
  // must not report the microphone on again when it resolves.
  const mutePendingRef = useRef(false);
  // Which mute set that marker. A superseded mute settles later too and must
  // not clear a marker a newer mute now owns.
  const muteOwnerEpochRef = useRef<number | null>(null);
  // A typed answer's discard restart may still be running. Completion queues
  // its capture stop behind it even while `micOnRef` already reads off.
  const discardRestartRef = useRef<Promise<void> | null>(null);
  // Set when completion gave up on a mute flush. The adapter may still settle
  // that flush, so a late candidate turn must not claim a saved answer.
  const flushFencedRef = useRef(false);
  const completionRunningRef = useRef(false);
  const completionFailedRef = useRef(false);
  // A rejected flush during completion stops the save. A successful retry must
  // resume it; ordinary voice retries must not.
  const completionInterruptedRef = useRef(false);
  const persistedRef = useRef(false);
  const closedRef = useRef(false);

  const update = useCallback((patch: Partial<RoomState>) => {
    const next = { ...viewRef.current, ...patch };
    viewRef.current = next;
    if (mountedRef.current) setView(next);
  }, []);

  const setTypedDraft = useCallback(
    (value: string) => {
      typedDraftRef.current = value;
      update({ typedDraft: value });
    },
    [update],
  );

  const appendLine = useCallback(
    (line: ConversationLine) => {
      update({ lines: upsertConversationLine(viewRef.current.lines, line) });
    },
    [update],
  );

  const stopMicLevel = useCallback(() => {
    levelStopRef.current?.();
    levelStopRef.current = null;
    const pendingCtx = levelCtxRef.current;
    levelCtxRef.current = null;
    if (pendingCtx) closeMicAudioContext(pendingCtx);
  }, []);

  // Remember a flush until it settles so completion can wait for it. The
  // returned promise is the tracked one, so awaiting it still propagates the
  // provider failure to the caller.
  const trackFlush = useCallback(<T,>(run: Promise<T>): Promise<T> => {
    let tracked: Promise<T> | null = null;
    const clear = () => {
      if (flushInFlightRef.current === tracked) flushInFlightRef.current = null;
    };
    tracked = run.then(
      (value) => {
        clear();
        return value;
      },
      (cause) => {
        clear();
        throw cause;
      },
    );
    flushInFlightRef.current = tracked;
    return tracked;
  }, []);

  const beginCompletion = useCallback(async (force = false) => {
    // Completion ends the call. Release the level tap and the provider capture
    // before saving or closing: showing the microphone as off must mean audio is
    // no longer forwarded, even when the save later fails. stopCapture posts
    // nothing and retries nothing, so no turn can land after the save starts.
    const wasMicOn = micOnRef.current;
    // A typed answer's discard may have restarted capture while the room
    // already shows the microphone as off. It still owns provider capture, so
    // completion must stop it once the restart settles.
    const pendingRestart = discardRestartRef.current;
    // A `setMic(true)` may still be waiting for permission or provider startup.
    // `micOnRef` reads false until it succeeds, but the capture it opens would
    // start forwarding audio after the save, so completion stops it too.
    const pendingEnable = micEnableRef.current;
    const generation = adapterGenerationRef.current;
    stopMicLevel();
    micEpochRef.current += 1;
    micOnRef.current = false;

    if (closedRef.current) {
      micBusyRef.current = false;
      update({
        completion: "complete",
        rejoinRequired: false,
        micOn: false,
        micBusy: false,
        micLevel: 0,
        isUserSpeaking: false,
      });
      return;
    }
    if (completionRunningRef.current) return;
    // A failed save waits for the caller's explicit retry; a late adapter
    // done event must not silently run script.complete() a second time.
    if (completionFailedRef.current && !force) {
      micBusyRef.current = false;
      update({ micOn: false, micBusy: false, micLevel: 0, isUserSpeaking: false });
      return;
    }

    completionRunningRef.current = true;
    // A completion that now runs (normally or as a resumed retry) no longer
    // needs the interrupted record.
    completionInterruptedRef.current = false;
    micBusyRef.current = wasMicOn;
    // A mute flush that has not settled yet still owns the last voice answer.
    // Save only after it settles, with a bounded wait so a stalled provider
    // cannot hold completion forever. On timeout the save proceeds by design;
    // the adapter refuses a turn that lands after completion.
    const flushWait = await settleInFlightFlush({
      inFlight: flushInFlightRef.current,
      timeoutMs: COMPLETION_FLUSH_TIMEOUT_MS,
      scheduleTimeout: (ms) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }),
    });
    if (!mountedRef.current || generation !== adapterGenerationRef.current) {
      return;
    }
    const flushDecision = completionAfterFlushWait(flushWait);
    if (flushDecision.fence) flushFencedRef.current = true;
    if (!flushDecision.save) {
      // The provider refused the last answer before the deadline. Saving now
      // would drop it, and advancing the epoch below would leave the mute with
      // no way to restore its Retry. Keep the room open on the retained answer.
      completionRunningRef.current = false;
      micBusyRef.current = false;
      // Remember that a successful voice retry must resume this save, not just
      // clear the error: the adapter already latched its end-of-call request.
      completionInterruptedRef.current = true;
      const action: RetryAction = { type: "voice" };
      failedActionRef.current = action;
      lastActionRef.current = action;
      update({
        completion: "idle",
        micOn: false,
        micBusy: false,
        micLevel: 0,
        isUserSpeaking: false,
        retryable: true,
        error: "Your answer could not be sent.",
      });
      return;
    }
    await releaseCaptureForCompletion(adapter, wasMicOn, {
      pendingRestart,
      pendingEnable,
    });
    if (!mountedRef.current || generation !== adapterGenerationRef.current) {
      return;
    }
    micBusyRef.current = false;
    update({
      completion: "running",
      micOn: false,
      micBusy: false,
      micLevel: 0,
      isUserSpeaking: false,
    });

    const completeAction: RetryAction = { type: "complete" };
    const closeAction: RetryAction = { type: "finish" };
    let outcome: CompletionOutcome;

    if (persistedRef.current) {
      lastActionRef.current = closeAction;
      try {
        await adapter.finish(script.closing);
        outcome = { ok: true };
      } catch (error) {
        outcome = { ok: false, step: "close", error };
      }
    } else {
      lastActionRef.current = completeAction;
      outcome = await completeThenClose({
        complete: () => script.complete(),
        close: () => {
          lastActionRef.current = closeAction;
          return adapter.finish(script.closing);
        },
      });
    }

    completionRunningRef.current = false;
    if (!mountedRef.current || generation !== adapterGenerationRef.current) {
      return;
    }

    if (!outcome.ok) {
      // A failed close still means the save succeeded; a retry resumes at the
      // close instead of persisting the conversation a second time.
      if (outcome.step === "close") persistedRef.current = true;
      completionFailedRef.current = true;
      const action = outcome.step === "complete" ? completeAction : closeAction;
      failedActionRef.current = action;
      update({
        completion: "failed",
        retryable: true,
        error: messageFrom(
          outcome.error,
          outcome.step === "complete"
            ? "The conversation could not be saved."
            : "The closing could not be delivered.",
        ),
      });
      return;
    }

    persistedRef.current = true;
    closedRef.current = true;
    completionFailedRef.current = false;
    update({ completion: "complete", rejoinRequired: false });
  }, [adapter, script, stopMicLevel, update]);

  const enqueueCommit = useCallback(
    (
      text: string,
      source: TurnSource,
      identity?: VoiceAnswer,
    ): Promise<void> => {
      // A callback left over from a replaced adapter must not reach the new one.
      if (adapter !== activeAdapterRef.current) return Promise.resolve();
      const generation = adapterGenerationRef.current;
      const run = commitQueueRef.current.then(async () => {
        const voiceSuperseded =
          source === "voice" &&
          identity !== undefined &&
          isSupersededVoice(commitOrderRef.current, identity);
        if (
          !shouldDispatchCommit({
            mounted: mountedRef.current,
            generation,
            currentGeneration: adapterGenerationRef.current,
            adapterOwned: activeAdapterRef.current === adapter,
            completing:
              completionRunningRef.current || completionFailedRef.current,
            closed: closedRef.current,
            persisted: persistedRef.current,
            voiceSuperseded,
          })
        ) {
          return;
        }
        const action: RetryAction = { type: "commit", text, source, identity };
        lastActionRef.current = action;
        try {
          await adapter.commitTurn(text, source);
          // The adapter accepted the answer. A generic retry from here must
          // never replay it; only a still-failing commit stays retryable.
          lastActionRef.current = lastActionAfterCommit({
            lastAction: lastActionRef.current,
            committed: action,
            succeeded: true,
          });
        } catch (cause) {
          if (
            !mountedRef.current ||
            generation !== adapterGenerationRef.current ||
            activeAdapterRef.current !== adapter
          ) {
            return;
          }
          const cancelled = isTurnCancelled(cause);
          const rejected = commitRejectionEffect({ source, cancelled });
          if (cancelled && lastActionRef.current === action) {
            // The room rejected the turn because it closed. Replaying it later
            // is a dead end, so it must not stay the retry record.
            lastActionRef.current = null;
          }
          if (rejected.installRetry) {
            failedActionRef.current = action;
            update({
              retryable: true,
              error: messageFrom(
                cause,
                source === "typed"
                  ? "Your typed answer could not be sent."
                  : "Your spoken answer could not be sent.",
              ),
            });
          }
          if (rejected.restoreTypedDraft) {
            if (typedDraftRef.current === "") setTypedDraft(text);
          } else if (
            rejected.restoreCaption &&
            !viewRef.current.candidateCaption.trim()
          ) {
            update({ candidateCaption: text });
          }
        }
      });
      commitQueueRef.current = run.catch(() => undefined);
      return run;
    },
    [adapter, setTypedDraft, update],
  );

  const handleEvent = useCallback(
    (event: ConversationEvent) => {
      if (!mountedRef.current) return;
      // A timed-out mute flush may still settle. Its late candidate turn was
      // not in the plan read for the save, so it must not appear committed.
      if (!allowsFencedEvent(flushFencedRef.current, event)) return;
      switch (event.type) {
        case "status": {
          update({ adapterStatus: event.status });
          if (event.status === "done") {
            update({ adapterDone: true, rejoinRequired: false });
            void beginCompletion();
          }
          break;
        }
        case "opening": {
          // The adapter received the greeting through start(input), so an
          // empty opening is an adapter decision, never a cue to synthesize a
          // second greeting here.
          const text = event.text.trim();
          if (text) {
            appendLine({ speaker: "interviewer", text, final: true });
          }
          break;
        }
        case "reply": {
          const text = event.text.trim();
          if (text) {
            appendLine({
              speaker: "interviewer",
              text,
              itemId: event.itemId,
              final: true,
            });
          }
          break;
        }
        case "caption": {
          if (event.speaker === "interviewer") {
            const text = event.text.trim();
            if (event.final && text) {
              appendLine({
                speaker: "interviewer",
                text,
                itemId: event.itemId,
                final: true,
              });
            }
            break;
          }
          if (!event.final) {
            captionItemIdRef.current = event.itemId ?? null;
            update({ candidateCaption: event.text });
            break;
          }
          const text = event.text.trim();
          if (!text) {
            // An empty final may also be an older held utterance settling. It
            // clears the caption only when it owns what is on screen.
            const cleared = captionAfterFinal({
              active: {
                text: viewRef.current.candidateCaption,
                itemId: captionItemIdRef.current,
              },
              final: { text: "", itemId: event.itemId },
            });
            if (cleared.active) {
              captionItemIdRef.current = null;
              update({ candidateCaption: "" });
            }
            break;
          }
          // A held final may be released after a newer partial is already on
          // screen. It still commits (it is a real answer), but it must not
          // replace that partial, and dropping it must not clear it either.
          const finalCaption = captionAfterFinal({
            active: {
              text: viewRef.current.candidateCaption,
              itemId: captionItemIdRef.current,
            },
            final: { text: event.text, itemId: event.itemId },
          });
          captionItemIdRef.current = finalCaption.itemId;
          update({ candidateCaption: finalCaption.text });
          const decision = nextCommitAction(commitOrderRef.current, {
            type: "voiceFinal",
            text,
            itemId: event.itemId,
          });
          commitOrderRef.current = decision.state;
          if (decision.submit) {
            if (decision.submit.source === "voice") {
              submittedCaptionRef.current = {
                text,
                itemId: event.itemId ?? null,
              };
            }
            void enqueueCommit(
              decision.submit.text,
              decision.submit.source,
              decision.submit.source === "voice"
                ? { text: decision.submit.text, itemId: event.itemId }
                : undefined,
            );
          } else if (decision.dropped) {
            const dropped = captionAfterDroppedFinal(finalCaption);
            captionItemIdRef.current = dropped.itemId;
            if (dropped.clear) update({ candidateCaption: dropped.text });
          }
          break;
        }
        case "speaking": {
          // Synchronous mirror: adapters and the level monitor read this per
          // capture window, so a window that ends just after playback stops
          // cannot be mistaken for candidate speech.
          speakingRef.current = event.speaking;
          update({
            isAgentSpeaking: event.speaking,
            ...(event.speaking ? { isUserSpeaking: false } : {}),
          });
          break;
        }
        case "turnCommitted": {
          const line = committedCandidateLine({
            text: event.text,
            id: event.id,
          });
          if (line) appendLine(line);
          const decision = nextCommitAction(commitOrderRef.current, {
            type: "turnCommitted",
            text: event.text,
            id: event.id,
          });
          commitOrderRef.current = decision.state;
          if (event.source === "voice") {
            // The composed adapter commits with its submission key, so the
            // caption clears by the identity the hook submitted, not by the id
            // on the event. Consumed either way: this submission is settled.
            const submitted = submittedCaptionRef.current;
            submittedCaptionRef.current = null;
            if (
              ownsSubmittedCaption({
                active: {
                  text: viewRef.current.candidateCaption,
                  itemId: captionItemIdRef.current,
                },
                submitted,
              })
            ) {
              captionItemIdRef.current = null;
              update({ candidateCaption: "" });
            }
          }
          if (line) {
            // A held final may commit while a newer partial is on screen, and
            // the two can share words. Only this turn's own caption may clear.
            const caption = captionAfterTurnCommitted({
              active: {
                text: viewRef.current.candidateCaption,
                itemId: captionItemIdRef.current,
              },
              committed: { text: line.text, itemId: event.id },
            });
            if (caption.clear) {
              captionItemIdRef.current = caption.itemId;
              update({ candidateCaption: caption.text });
            }
          }
          break;
        }
        case "retract": {
          // A retracted line is removed by identity; it is never replaced by an
          // older caption, and the live caption is cleared only when it is the
          // item the provider retracted.
          const result = applyRetract(
            {
              lines: viewRef.current.lines,
              activeCandidateItemId: captionItemIdRef.current,
            },
            event,
          );
          captionItemIdRef.current = result.activeCandidateItemId;
          const lines =
            result.lines.length === viewRef.current.lines.length
              ? viewRef.current.lines
              : result.lines;
          update(
            result.clearedActiveCaption
              ? { candidateCaption: "", lines }
              : { lines },
          );
          break;
        }
        case "readyToFinish": {
          void beginCompletion();
          break;
        }
        case "done": {
          update({ adapterDone: true, rejoinRequired: false });
          void beginCompletion();
          break;
        }
        case "error": {
          // An adapter error is never swallowed. A connection failure while the
          // room is still starting must retry startup, even when the start call
          // itself already resolved; a capture death recovers capture; other
          // retryable errors replay the action that is still in flight. A failed
          // relay restart is reported by discardSpoken()'s result, not inferred
          // from an error code.
          const startupFailed =
            viewRef.current.adapterStatus === "connecting" ||
            viewRef.current.adapterStatus === "idle";
          const deadCapture = captureDeadAfterError({
            retryable: event.error.retryable,
            startupFailed,
            errorCode: event.error.code,
          });
          const action = retryActionAfterAdapterError({
            retryable: event.error.retryable,
            startupFailed,
            errorCode: event.error.code,
            lastAction: lastActionRef.current,
          });
          failedActionRef.current = action;
          if (deadCapture) {
            // The provider capture is gone and the adapter discarded its handle.
            // The level monitor's own getUserMedia stream is the only thing still
            // listening, so release it and report the microphone off: otherwise
            // the room pulses as if it were recording while the provider hears
            // nothing. The in-flight enable, if any, is fenced by the epoch.
            micEpochRef.current += 1;
            micOnRef.current = false;
            micBusyRef.current = false;
            stopMicLevel();
            update(micViewAfterRestartFailure());
          }
          update({
            retryable: action !== null,
            // Sticky until a start attempt or `done`: once the room is gone,
            // later errors from teardown must not hide the rejoin affordance.
            // A done/closed room never asks to rejoin.
            rejoinRequired:
              !viewRef.current.adapterDone &&
              !closedRef.current &&
              (requiresRejoin(event.error) ||
                viewRef.current.rejoinRequired),
            error: event.error.message.trim() || "The conversation failed.",
          });
          break;
        }
      }
    },
    [appendLine, beginCompletion, enqueueCommit, stopMicLevel, update],
  );

  const ensureStarted = useCallback((): Promise<void> => {
    const existing = startGateRef.current;
    if (existing && existing.adapter === adapter) return existing.ensure();

    const gate = createStartGate({
      adapter,
      start: () => {
        lastActionRef.current = { type: "start" };
        // A new connection attempt supersedes the old room, so any previous
        // rejoin requirement no longer describes what is on screen.
        update({ rejoinRequired: false });
        return adapter.start({
          candidateName,
          greeting: script.greeting(candidateName),
          asksReady: script.asksReady,
        });
      },
      onFailure: (cause) => {
        if (!mountedRef.current || activeAdapterRef.current !== adapter) return;
        failedActionRef.current = { type: "start" };
        update({
          retryable: true,
          error: messageFrom(cause, "The conversation could not start."),
        });
      },
    });
    startGateRef.current = gate;
    return gate.ensure();
  }, [adapter, candidateName, script, update]);

  const retryStart = useCallback((): Promise<void> => {
    const gate = startGateRef.current;
    if (gate && gate.adapter === adapter) return gate.retry();
    return ensureStarted();
  }, [adapter, ensureStarted]);

  const startMicLevel = useCallback(
    (epoch: number, ctx: AudioContext, stream: Promise<MediaStream>) => {
      levelCtxRef.current = ctx;
      void (async () => {
        let media: MediaStream;
        try {
          media = await stream;
        } catch {
          if (levelCtxRef.current === ctx) {
            levelCtxRef.current = null;
            closeMicAudioContext(ctx);
          }
          return;
        }
        const held = levelCtxRef.current;
        if (
          held !== ctx ||
          epoch !== micEpochRef.current ||
          !mountedRef.current ||
          !micOnRef.current
        ) {
          media.getTracks().forEach((track) => track.stop());
          if (held === ctx) {
            levelCtxRef.current = null;
            closeMicAudioContext(ctx);
          }
          return;
        }
        levelCtxRef.current = null;
        const stop = startAnalyserMonitor(ctx, media, ({ rms, speaking }) => {
          if (epoch !== micEpochRef.current || !mountedRef.current) return;
          const active = micRelayActive({
            relayStopped: false,
            stale: false,
            speaking: speakingRef.current,
          });
          update({ micLevel: rms, isUserSpeaking: speaking && active });
        });
        levelStopRef.current = stop;
      })();
    },
    [update],
  );

  const startMic = useCallback(async () => {
    if (micBusyRef.current) return;
    const epoch = micEpochRef.current + 1;
    micEpochRef.current = epoch;
    const action: RetryAction = { type: "setMic", on: true };
    lastActionRef.current = action;
    micBusyRef.current = true;
    failedActionRef.current = null;
    update({ micBusy: true, error: null, retryable: false });

    // The context and permission request start on the click (mobile Safari
    // requires the user gesture), and are wired to capture once it resolves.
    const levelCtx = createMicAudioContext();
    const levelStream = requestLevelStream();

    let enabling: Promise<void> | null = null;
    try {
      enabling = adapter.setMic(true);
      micEnableRef.current = enabling;
      await enabling;
      if (epoch !== micEpochRef.current || !mountedRef.current) {
        // Completion (or a newer mute) already owns the microphone. Stop only:
        // `setMic(false)` can finalize and submit audio captured after the save
        // began, so it must never run from a stale continuation.
        void adapter.stopCapture().catch(() => undefined);
        closeMicAudioContext(levelCtx);
        if (levelStream) {
          void levelStream
            .then((media) => media.getTracks().forEach((track) => track.stop()))
            .catch(() => undefined);
        }
        return;
      }
      micOnRef.current = true;
      micBusyRef.current = false;
      update({ micOn: true, micBusy: false });
      if (levelCtx && levelStream) {
        startMicLevel(epoch, levelCtx, levelStream);
      } else {
        closeMicAudioContext(levelCtx);
        if (levelStream) {
          void levelStream
            .then((media) => media.getTracks().forEach((track) => track.stop()))
            .catch(() => undefined);
        }
      }
    } catch (cause) {
      closeMicAudioContext(levelCtx);
      if (levelStream) {
        void levelStream
          .then((media) => media.getTracks().forEach((track) => track.stop()))
          .catch(() => undefined);
      }
      if (!mountedRef.current || epoch !== micEpochRef.current) return;
      micOnRef.current = false;
      micBusyRef.current = false;
      failedActionRef.current = action;
      update({
        micOn: false,
        micBusy: false,
        retryable: true,
        error: messageFrom(
          cause,
          "Microphone access was denied. Type your answer below instead.",
        ),
      });
    } finally {
      // No longer pending once it settled; a later completion must stop the
      // capture this enable left open, not wait for this call again.
      if (enabling !== null && micEnableRef.current === enabling) {
        micEnableRef.current = null;
      }
    }
  }, [adapter, startMicLevel, update]);

  const flushOnly = useCallback(async () => {
    const action: RetryAction = { type: "flush" };
    lastActionRef.current = action;
    try {
      await adapter.flushSpoken();
    } catch (cause) {
      if (!mountedRef.current) return;
      failedActionRef.current = action;
      update({
        retryable: true,
        error: messageFrom(cause, "Your answer could not be sent."),
      });
    }
  }, [adapter, update]);

  const stopMic = useCallback(async () => {
    if (micBusyRef.current) return;
    const bufferedText = viewRef.current.candidateCaption.trim();
    const plan = nextMicAction({
      micOn: true,
      bufferedCaption: bufferedText,
    });
    const epoch = micEpochRef.current + 1;
    micEpochRef.current = epoch;
    micBusyRef.current = true;
    mutePendingRef.current = true;
    muteOwnerEpochRef.current = epoch;
    update({ micBusy: true });

    let failure:
      | { kind: "retry"; action: RetryAction; cause: unknown }
      | { kind: "stale"; message: string }
      | null = null;

    // Muting is a submit gesture: flush the words the provider already heard
    // before capture stops. An empty caption is a no-op, not an error.
    if (plan.kind === "stop" && plan.flush) {
      const flushAction: RetryAction = { type: "voice" };
      lastActionRef.current = flushAction;
      const outcome = await flushThenReleaseCapture({
        flushSpoken: () => trackFlush(adapter.flushSpoken()),
        stopCapture: () => adapter.stopCapture(),
      });
      if (outcome.flushError !== null) {
        const flushFailure = muteFlushFailure(outcome.flushError);
        if (flushFailure.action === null) {
          // The interview already left this answer's unit and the adapter
          // cleared it, so there is nothing left to resend. Release capture and
          // report the loss instead of offering a retry that cannot work.
          failure = { kind: "stale", message: flushFailure.message };
        } else {
          // Nothing was submitted, so capture and the retained answer stay with
          // the adapter. The retry is another flush (same identity, same tail);
          // stopping here would discard audio the upload never sent.
          failure = {
            kind: "retry",
            action: flushAction,
            cause: outcome.flushError,
          };
        }
      } else if (outcome.stopError !== null) {
        // The answer reached the server. Only releasing capture is left; mute
        // would submit the same answer a second time.
        failure = {
          kind: "retry",
          action: { type: "releaseCapture" },
          cause: outcome.stopError,
        };
      }
    } else {
      const stopAction: RetryAction = { type: "setMic", on: false };
      lastActionRef.current = stopAction;
      try {
        // The empty-caption mute still calls setMic(false), which may upload and
        // post inside that call. Completion must be able to wait for it.
        await trackFlush(adapter.setMic(false));
      } catch (cause) {
        failure = { kind: "retry", action: stopAction, cause };
      }
    }

    // Only the mute that set the marker may clear it. A superseded mute settles
    // later too, and must leave a newer mute's marker (and microphone) alone.
    const settledMute = muteAfterSettle({
      ownerEpoch: muteOwnerEpochRef.current,
      settlingEpoch: epoch,
    });
    muteOwnerEpochRef.current = settledMute.ownerEpoch;
    mutePendingRef.current = settledMute.pending;
    if (epoch !== micEpochRef.current || !mountedRef.current) return;

    stopMicLevel();
    micOnRef.current = false;
    micBusyRef.current = false;

    if (failure) {
      if (failure.kind === "stale") {
        // The adapter already cleared the answer: no retry may resubmit it, and
        // capture is released with a stop-only call, never a submitting mute.
        failedActionRef.current = null;
        lastActionRef.current = null;
        void adapter.stopCapture().catch(() => undefined);
        update({
          micOn: false,
          micBusy: false,
          isUserSpeaking: false,
          micLevel: 0,
          retryable: false,
          error: failure.message,
        });
        return;
      }
      // The adapter keeps the failed flush's session but closes its relay, so
      // the microphone is honestly off. The answer and its audio are still
      // retained there; Retry flushes that answer again under the same identity,
      // and stopCapture is deliberately not called on this path.
      failedActionRef.current = failure.action;
      update({
        micOn: false,
        micBusy: false,
        isUserSpeaking: false,
        micLevel: 0,
        retryable: true,
        error: messageFrom(
          failure.cause,
          failure.action.type === "voice"
            ? "Your answer could not be sent."
            : "The microphone could not be stopped.",
        ),
      });
      return;
    }
    update({ micOn: false, micBusy: false, isUserSpeaking: false, micLevel: 0 });
  }, [adapter, stopMicLevel, trackFlush, update]);

  const resumeVoiceAndCapture = useCallback(async () => {
    if (micBusyRef.current) return;
    const generation = adapterGenerationRef.current;
    const retry: RetryAction = { type: "voice" };
    lastActionRef.current = retry;
    micBusyRef.current = true;
    update({
      micBusy: true,
      isUserSpeaking: false,
      micLevel: 0,
      error: null,
      retryable: false,
    });
    // Submit the retained answer before asking for a microphone again. The
    // adapter's flush replays the finalized text under its original key, or
    // finalizes the retained recording again; a plain setMic(true) could land
    // on that stale session and show a live microphone that captures nothing.
    const outcome = await flushThenReleaseCapture({
      flushSpoken: () => trackFlush(adapter.flushSpoken()),
      stopCapture: () => adapter.stopCapture(),
    });
    if (!mountedRef.current || generation !== adapterGenerationRef.current) {
      return;
    }
    const next = nextVoiceRetry(outcome);
    if (next !== null) {
      failedActionRef.current =
        next === "release" ? { type: "releaseCapture" } : retry;
      micBusyRef.current = false;
      update({
        micOn: false,
        micBusy: false,
        retryable: true,
        error: messageFrom(
          outcome.flushError ?? outcome.stopError,
          next === "flush"
            ? "Your answer could not be sent."
            : "The microphone could not be stopped.",
        ),
      });
      return;
    }
    micBusyRef.current = false;
    failedActionRef.current = null;
    if (
      closedRef.current ||
      persistedRef.current ||
      completionRunningRef.current ||
      completionFailedRef.current
    ) {
      update({ micOn: false, micBusy: false });
      return;
    }
    if (
      shouldResumeInterruptedCompletion({
        interrupted: completionInterruptedRef.current,
        retry: next,
      })
    ) {
      // The rejected flush stopped a save. With the answer now through, finish
      // that save instead of opening a fresh capture on a finishing room.
      completionInterruptedRef.current = false;
      update({ micOn: false, micBusy: false, error: null, retryable: false });
      void beginCompletion();
      return;
    }
    // The retained session is released, so this starts a fresh capture rather
    // than resuming a dead one. startMic owns the permission and failure path.
    await startMic();
  }, [adapter, beginCompletion, startMic, trackFlush, update]);

  const onToggleMute = useCallback(() => {
    if (
      !micTapAllowed({
        micBusy: micBusyRef.current,
        roomClosed: closedRef.current,
        persisted: persistedRef.current,
        completionRunning: completionRunningRef.current,
        completionFailed: completionFailedRef.current,
      })
    ) {
      return;
    }
    const tap = micTapAction({
      micOn: micOnRef.current,
      voiceRetryPending: failedActionRef.current?.type === "voice",
    });
    if (tap === "stop") {
      void stopMic();
    } else if (tap === "resumeVoice") {
      void resumeVoiceAndCapture();
    } else {
      void startMic();
    }
  }, [resumeVoiceAndCapture, startMic, stopMic]);

  const submitTyped = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (
        closedRef.current ||
        persistedRef.current ||
        completionRunningRef.current ||
        completionFailedRef.current
      ) {
        return;
      }
      const bufferedText = viewRef.current.candidateCaption.trim();
      const buffered = bufferedText
        ? { text: bufferedText, itemId: captionItemIdRef.current ?? undefined }
        : null;
      const decision = nextCommitAction(commitOrderRef.current, {
        type: "typed",
        text: trimmed,
        buffered,
      });
      commitOrderRef.current = decision.state;
      if (decision.superseded) {
        // The typed answer owns this turn. Drop only the utterance currently
        // buffered, at the moment of typing: the relay restarts, so speech the
        // candidate starts afterwards is a new answer that a later mute still
        // submits normally. The caption is cleared so the replaced words cannot
        // be flushed later.
        captionItemIdRef.current = null;
        submittedCaptionRef.current = null;
        update({ candidateCaption: "" });
        const micWasOn = micOnRef.current;
        // A mute that is already settling owns the microphone. This discard
        // overlaps it, so when the restart resolves it must not report the
        // microphone on again; the mute's own settle is the last word.
        const muteOwnedAtSubmit = mutePendingRef.current;
        if (micWasOn) {
          // discardSpoken finalizes and restarts the relay. During that gap
          // audio reaches neither the old nor the new capture session, so the
          // microphone is reported as starting rather than on.
          const pending = micStateAfterRestart({
            micWasOn,
            outcome: "pending",
          });
          micOnRef.current = pending.micOn;
          micBusyRef.current = pending.micBusy;
          update({ ...pending, isUserSpeaking: false, micLevel: 0 });
        }
        const settled = discardSupersededAnswer({
          superseded: decision.superseded,
          discardSpoken: (itemId) => adapter.discardSpoken(itemId),
        }).then((outcome) => {
          if (!mountedRef.current || activeAdapterRef.current !== adapter) return;
          const restart = discardRestartDecision({
            micWasOn,
            muteOwnedAtSubmit,
            mutePending: mutePendingRef.current,
            outcome:
              outcome.error !== null || !outcome.resumed
                ? "failed"
                : "resumed",
            roomActive:
              !closedRef.current &&
              !persistedRef.current &&
              !completionRunningRef.current &&
              !completionFailedRef.current,
          });
          if (restart.kind === "terminal") {
            // The relay never came back and this discard owns the cleanup.
            // Capture and the independent level tap must both stop; the typed
            // answer is unaffected.
            stopMicLevel();
            micOnRef.current = false;
            micBusyRef.current = false;
            update(micViewAfterRestartFailure());
            void adapter.stopCapture().catch(() => undefined);
          } else if (restart.kind === "restore") {
            // This discard owns the restart: report mic-on only after capture
            // actually resumed. A mute or completion that owns the microphone
            // keeps its own state.
            micOnRef.current = restart.micOn;
            micBusyRef.current = restart.micBusy;
            update({ micOn: restart.micOn, micBusy: restart.micBusy });
          }
          if (outcome.error === null) return;
          const failure = discardFailureState({
            activeRetry: failedActionRef.current !== null,
            message: messageFrom(
              outcome.error,
              "The replaced spoken answer could not be discarded.",
            ),
          });
          // A discard failure must not overwrite an active retry (typically the
          // typed answer that caused the discard). Alone it reports, without
          // offering a typed retry that does not exist.
          if (failure.action === "report") {
            update({ error: failure.error, retryable: failure.retryable });
          }
        });
        // Completion must stop capture after this restart settles even though
        // the room already reports the microphone off while it is pending.
        const priorRestart = discardRestartRef.current ?? Promise.resolve();
        const trackedRestart = priorRestart
          .then(() => settled)
          .then(
            () => undefined,
            () => undefined,
          );
        discardRestartRef.current = trackedRestart;
        void trackedRestart.then(() => {
          if (discardRestartRef.current === trackedRestart) {
            discardRestartRef.current = null;
          }
        });
      }
      setTypedDraft("");
      void enqueueCommit(trimmed, "typed");
    },
    [adapter, enqueueCommit, setTypedDraft, stopMicLevel, update],
  );

  const finish = useCallback(() => {
    void beginCompletion(true);
  }, [beginCompletion]);

  const retryAction = useCallback(() => {
    const action = failedActionRef.current;
    if (!action) return;
    failedActionRef.current = null;
    update({ error: null, retryable: false });
    switch (action.type) {
      case "start":
        void retryStart();
        break;
      case "commit":
        void enqueueCommit(action.text, action.source, action.identity);
        break;
      case "flush":
        void flushOnly();
        break;
      case "setMic":
        if (action.on) void startMic();
        else void stopMic();
        break;
      case "voice": {
        void (async () => {
          const generation = adapterGenerationRef.current;
          const retry: RetryAction = { type: "voice" };
          lastActionRef.current = retry;
          micBusyRef.current = true;
          update({ micBusy: true, isUserSpeaking: false, micLevel: 0 });
          const outcome = await flushThenReleaseCapture({
            flushSpoken: () => trackFlush(adapter.flushSpoken()),
            stopCapture: () => adapter.stopCapture(),
          });
          if (
            !mountedRef.current ||
            generation !== adapterGenerationRef.current
          ) {
            return;
          }
          const next = nextVoiceRetry(outcome);
          if (next === null) {
            stopMicLevel();
            micOnRef.current = false;
            micBusyRef.current = false;
            // Completion may have begun and failed while this release was
            // settling. Its failed save owns the retry slot; clearing it here
            // would leave completion "failed" with no way to retry.
            const settled = voiceRetrySettled({
              failureRecorded:
                failedActionRef.current !== null ||
                completionFailedRef.current,
            });
            if (settled.clearFailure) failedActionRef.current = null;
            update({
              micOn: false,
              micBusy: false,
              isUserSpeaking: false,
              micLevel: 0,
              ...(settled.clearError
                ? { retryable: false, error: null }
                : {}),
            });
            if (
              shouldResumeInterruptedCompletion({
                interrupted: completionInterruptedRef.current,
                retry: next,
              })
            ) {
              // This retry got through the flush that completion had to reject.
              // Resume that save rather than leaving the room open on a latched
              // end-of-call request.
              completionInterruptedRef.current = false;
              void beginCompletion();
            }
            return;
          }
          // A failed flush keeps the answer and its capture: retry the flush. A
          // successful flush that could not stop capture keeps only the
          // release; resubmitting here would store the answer twice.
          failedActionRef.current =
            next === "release" ? { type: "releaseCapture" } : retry;
          micBusyRef.current = false;
          update({
            retryable: true,
            // A failed flush retained the session with its relay closed; a
            // failed release left capture stopping. Both are honestly off.
            micOn: false,
            micBusy: false,
            error: messageFrom(
              outcome.flushError ?? outcome.stopError,
              next === "flush"
                ? "Your answer could not be sent."
                : "The microphone could not be stopped.",
            ),
          });
        })();
        break;
      }
      case "releaseCapture": {
        void (async () => {
          const generation = adapterGenerationRef.current;
          const retry: RetryAction = { type: "releaseCapture" };
          lastActionRef.current = retry;
          // The retry owns the microphone until the stop settles. A tap during
          // the wait would enter startMic() and queue setMic(true) behind this
          // stop; the capture it opens can outlive the release, so completion
          // then reads the microphone as off, skips its own stop, and saves
          // while audio is forwarded.
          const pending = micDuringCaptureRelease("pending");
          micOnRef.current = pending.micOn;
          micBusyRef.current = pending.micBusy;
          update(pending);
          try {
            await adapter.stopCapture();
          } catch (cause) {
            if (
              !mountedRef.current ||
              generation !== adapterGenerationRef.current
            ) {
              return;
            }
            // Ownership is released on failure too: the control works again and
            // the release retry stays visible. A rejected stop is not proof that
            // capture is listening, so the microphone is still reported off.
            const failed = micDuringCaptureRelease("failed");
            micOnRef.current = failed.micOn;
            micBusyRef.current = failed.micBusy;
            failedActionRef.current = retry;
            update({
              ...failed,
              retryable: true,
              error: messageFrom(cause, "The microphone could not be stopped."),
            });
            return;
          }
          if (
            !mountedRef.current ||
            generation !== adapterGenerationRef.current
          ) {
            return;
          }
          stopMicLevel();
          const released = micDuringCaptureRelease("released");
          micOnRef.current = released.micOn;
          micBusyRef.current = released.micBusy;
          failedActionRef.current = null;
          update({
            ...released,
            isUserSpeaking: false,
            micLevel: 0,
            retryable: false,
            error: null,
          });
          // A voice retry that flushed the answer but could not stop capture was
          // downgraded to this release-only action. If that retry was resuming
          // an interrupted completion, the save is still owed: the adapter
          // latched `readyToFinish` once and will not ask again. Resume it
          // without flushing or resending; an ordinary release (a mute whose
          // stop failed) has no interrupted completion and changes nothing.
          if (
            shouldResumeInterruptedCompletion({
              interrupted: completionInterruptedRef.current,
              retry: null,
            })
          ) {
            completionInterruptedRef.current = false;
            void beginCompletion();
          }
        })();
        break;
      }
      case "complete":
      case "finish":
        void beginCompletion(true);
        break;
    }
  }, [
    adapter,
    beginCompletion,
    enqueueCommit,
    flushOnly,
    retryStart,
    startMic,
    stopMic,
    stopMicLevel,
    trackFlush,
    update,
  ]);

  // The adapter lifecycle must not re-run for presentation-only changes such as
  // a new candidateName: a re-subscribe that clears the mic refs without
  // stopping adapter capture leaves the toggle out of sync. These refs always
  // hold the latest callbacks so the subscription can be renewed independently.
  const handleEventRef = useRef(handleEvent);
  const ensureStartedRef = useRef(ensureStarted);

  useEffect(() => {
    handleEventRef.current = handleEvent;
    ensureStartedRef.current = ensureStarted;
  });

  useEffect(() => {
    if (activeAdapterRef.current !== adapter) {
      activeAdapterRef.current = adapter;
      adapterGenerationRef.current += 1;
      // Work queued for the previous adapter never reaches the new one.
      commitQueueRef.current = Promise.resolve();
      startGateRef.current = null;
      viewRef.current = INITIAL_STATE;
      setView(INITIAL_STATE);
      commitOrderRef.current = EMPTY_COMMIT_ORDER;
      captionItemIdRef.current = null;
      submittedCaptionRef.current = null;
      speakingRef.current = false;
      micOnRef.current = false;
      micBusyRef.current = false;
      micEnableRef.current = null;
      flushInFlightRef.current = null;
      mutePendingRef.current = false;
      muteOwnerEpochRef.current = null;
      discardRestartRef.current = null;
      flushFencedRef.current = false;
      completionRunningRef.current = false;
      completionFailedRef.current = false;
      completionInterruptedRef.current = false;
      persistedRef.current = false;
      closedRef.current = false;
      lastActionRef.current = null;
      failedActionRef.current = null;
    }

    mountedRef.current = true;
    // A StrictMode re-setup of the same adapter must not dispose it: the
    // pending disposal below is cancelled by this filter.
    pendingDisposesRef.current = pendingDisposesRef.current.filter(
      (entry) => entry.adapter !== adapter,
    );

    const unsubscribe = adapter.subscribe((event) =>
      handleEventRef.current(event),
    );
    void ensureStartedRef.current();

    return () => {
      mountedRef.current = false;
      unsubscribe();
      // Invalidating the epoch makes any in-flight startMic/getUserMedia stop
      // and release its stream instead of re-arming the pulse after a
      // StrictMode replay.
      micEpochRef.current += 1;
      stopMicLevel();
      speakingRef.current = false;
      micOnRef.current = false;
      micBusyRef.current = false;
      micEnableRef.current = null;
      flushInFlightRef.current = null;
      mutePendingRef.current = false;
      muteOwnerEpochRef.current = null;
      discardRestartRef.current = null;
      flushFencedRef.current = false;
      completionInterruptedRef.current = false;

      const token = {};
      pendingDisposesRef.current.push({ adapter, token });
      queueMicrotask(() => {
        const list = pendingDisposesRef.current;
        const index = list.findIndex((entry) => entry.token === token);
        if (index < 0) return; // a StrictMode re-setup cancelled this disposal
        list.splice(index, 1);
        if (startGateRef.current?.adapter === adapter) {
          startGateRef.current = null;
        }
        void adapter.dispose().catch(() => undefined);
      });
    };
  }, [adapter, stopMicLevel]);

  const conversationLines = useMemo(() => {
    const lines: ConversationTranscriptLine[] = view.lines.map((line) => ({
      speaker: line.speaker === "interviewer" ? "AI Interviewer" : "You",
      text: line.text,
    }));
    const caption = view.candidateCaption.trim();
    if (caption) lines.push({ speaker: "You", text: caption });
    return lines;
  }, [view.lines, view.candidateCaption]);

  const transcriptLines = useMemo(
    () => conversationLines.slice(-2),
    [conversationLines],
  );

  const toggleOverlay = useCallback(() => {
    update({ overlayOpen: !viewRef.current.overlayOpen });
  }, [update]);

  const overlay = useMemo<ConversationOverlayView>(
    () => ({
      open: view.overlayOpen,
      onToggle: toggleOverlay,
      headingId: "live-transcript-heading",
      emptyMessage: "The conversation will appear here as it happens.",
      lines: conversationLines,
    }),
    [conversationLines, toggleOverlay, view.overlayOpen],
  );

  const status = statusAfterCompletion({
    adapterStatus: view.adapterStatus,
    completion: view.completion,
    adapterDone: view.adapterDone,
  });

  return {
    status,
    error: view.error,
    transcriptLines,
    overlay,
    candidateCaption: view.candidateCaption,
    isUserSpeaking: view.isUserSpeaking,
    isAgentSpeaking: view.isAgentSpeaking,
    micLevel: view.micLevel,
    micOn: view.micOn,
    micBusy: view.micBusy,
    typedDraft: view.typedDraft,
    setTypedDraft,
    onToggleMute,
    submitTyped,
    retry: view.error !== null && view.retryable ? retryAction : null,
    rejoinRequired: view.rejoinRequired,
    finish,
  };
}
