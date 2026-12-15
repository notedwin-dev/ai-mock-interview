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
 * Adapter codes that mean the room itself is gone. A fresh adapter is the only
 * recovery (the realtime adapter's `start()` is once-only), so a retry that
 * replays the last action cannot bring the candidate back. These cover a
 * dropped realtime connection, a refused room, an opening that never arrives,
 * a finish the worker never confirms, and a composed adapter that was already
 * disposed when a restored page tried to use it again.
 */
const REJOIN_ERROR_CODES: ReadonlySet<string> = new Set([
  "room_disconnected",
  "room_connect_failed",
  "worker_silent",
  "worker_done_timeout",
  "not_found",
  "disposed",
]);

/**
 * A disposed transport can only be replaced, and a session that answers 404 is
 * either gone or was already closed by this tab. Both are terminal for the
 * adapter, so the room offers a fresh connection instead of a dead end.
 */
export function requiresRejoin(error: {
  code: string;
  retryable: boolean;
}): boolean {
  if (error.code === "not_found" || error.code === "disposed") return true;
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
  /**
   * True while the plan is being saved and once it is persisted. The shell
   * disables the typed input and `submitTyped` refuses as defence in depth.
   */
  typedLocked: boolean;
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
 *
 * Identity, not shared words, decides when both sides are keyed. A newer partial
 * can legitimately be a prefix of an older answer's finalized text ("I" while
 * "I built an API" commits); clearing it would wipe the caption the candidate is
 * watching and its discard target. The text/prefix path is only for an unkeyed
 * caption or submission, where words are the only identity available.
 */
export function ownsSubmittedCaption(input: {
  active: CandidateCaptionView;
  submitted: { text: string; itemId: string | null } | null;
  /** The text of the turn the adapter just committed. */
  committed: { text: string };
}): boolean {
  const submitted = input.submitted;
  if (!submitted) return false;
  const activeText = input.active.text.trim();
  if (!activeText) return false;
  if (input.active.itemId && submitted.itemId) {
    return input.active.itemId === submitted.itemId;
  }
  const committedText = input.committed.text.trim();
  return activeText === committedText || committedText.startsWith(activeText);
}

/**
 * Keeps the candidate's own words when a spoken answer was transcribed but not
 * saved. The draft is a courtesy so the words are not lost; it is never sent
 * automatically, because answer retries were removed on purpose.
 */
export interface RetainedAnswerDraft {
  /** What the typed box shows. */
  draft: string;
  /**
   * Voice words that could not be moved into the box because it already held
   * text. Display copy only, never a retry payload.
   */
  unsavedText: string | null;
}

export function answerDraftAfterError(input: {
  unsavedText?: string | null;
  currentDraft: string;
}): RetainedAnswerDraft {
  const unsaved = input.unsavedText?.trim() ?? "";
  if (!unsaved) return { draft: input.currentDraft, unsavedText: null };
  if (input.currentDraft.trim()) {
    return { draft: input.currentDraft, unsavedText: unsaved };
  }
  return { draft: unsaved, unsavedText: null };
}

/**
 * The error line for a failed answer. When the typed box already held text the
 * voice words stay visible here instead of being dropped silently; they are
 * never resent.
 */
export function unsavedAnswerNotice(
  unsavedText: string | null,
  message: string,
): string {
  const base = message.trim() || "The conversation failed.";
  if (!unsavedText) return base;
  const shown =
    unsavedText.length > 300 ? `${unsavedText.slice(0, 297)}...` : unsavedText;
  return `${base} Your spoken answer was not saved: "${shown}"`;
}

export interface MicStartState {
  /** The pending plan save the tap must keep visible, if any. */
  saveAction: RetryAction | null;
  error: string | null;
  retryable: boolean;
}

/**
 * Turning the microphone on must not erase a ready plan's only Save action.
 * A save-only retry survives the tap; an ordinary microphone retry does not.
 */
export function micStartState(input: {
  lastAction: RetryAction | null;
  failedAction: RetryAction | null;
  error: string | null;
}): MicStartState {
  const save =
    [input.failedAction, input.lastAction].find(
      (action): action is RetryAction => action?.type === "complete",
    ) ?? null;
  if (save) return { saveAction: save, error: input.error, retryable: true };
  return { saveAction: null, error: null, retryable: false };
}

/**
 * The caption a voice answer was submitted from. One record exists per
 * submission, never a single shared slot: an earlier answer may still be posting
 * when the candidate mutes on a newer partial, and that newer record must not
 * replace the earlier one. The ledger is small and bounded so a commit that
 * never arrives cannot grow it for the room lifetime.
 */
export interface SubmittedCaptionRecord {
  text: string;
  itemId: string | null;
}

export const MAX_SUBMITTED_CAPTIONS = 8;

/** Record a caption at submit time, dropping the oldest beyond the bound. */
export function noteSubmittedCaption(
  records: readonly SubmittedCaptionRecord[],
  caption: SubmittedCaptionRecord,
): SubmittedCaptionRecord[] {
  const next = [...records, { text: caption.text, itemId: caption.itemId }];
  return next.length > MAX_SUBMITTED_CAPTIONS
    ? next.slice(next.length - MAX_SUBMITTED_CAPTIONS)
    : next;
}

/** Forget the record for a submission that will never commit. */
export function forgetSubmittedCaption(
  records: readonly SubmittedCaptionRecord[],
  caption: SubmittedCaptionRecord,
): SubmittedCaptionRecord[] {
  const index = records.findIndex(
    (record) =>
      (record.itemId ?? null) === (caption.itemId ?? null) &&
      record.text.trim() === caption.text.trim(),
  );
  if (index < 0) return records.slice();
  return [...records.slice(0, index), ...records.slice(index + 1)];
}

export interface SubmittedCaptionConsumption {
  /** The record this commit finalized owned the caption on screen. */
  owned: boolean;
  /** Every record except the one this commit consumed. */
  remaining: SubmittedCaptionRecord[];
}

/**
 * Consume at most one record for a committed turn. A commit can only settle its
 * own submission: an older answer committing must leave a newer answer's record
 * in place, so only the record whose caption this turn finalized is removed.
 *
 * The adapter does not expose the commit id to `commitTurn`/`flushSpoken`, only
 * on `turnCommitted`, so the turn is matched to its record by the text it
 * posted. An exact match is preferred; otherwise the longest submitted caption
 * that the committed text extends is the same utterance finalized with more
 * words. A commit that matches no record (a typed answer, restored history, an
 * unrelated turn) consumes nothing and clears nothing. The committed id is the
 * replay identity: once its record is consumed, a replay cannot clear again.
 */
export function consumeSubmittedCaption(input: {
  records: readonly SubmittedCaptionRecord[];
  active: CandidateCaptionView;
  committed: { text: string; id?: string };
}): SubmittedCaptionConsumption {
  const committedText = input.committed.text.trim();
  if (!committedText) {
    return { owned: false, remaining: input.records.slice() };
  }
  let index = input.records.findIndex(
    (record) => record.text.trim() === committedText,
  );
  if (index < 0) {
    let longest = 0;
    for (let position = 0; position < input.records.length; position += 1) {
      const caption = input.records[position].text.trim();
      if (
        caption.length > longest &&
        caption.length > 0 &&
        committedText.startsWith(caption)
      ) {
        longest = caption.length;
        index = position;
      }
    }
  }
  if (index < 0) {
    return { owned: false, remaining: input.records.slice() };
  }
  const record = input.records[index];
  return {
    owned: ownsSubmittedCaption({
      active: input.active,
      submitted: record,
      committed: { text: input.committed.text },
    }),
    remaining: [
      ...input.records.slice(0, index),
      ...input.records.slice(index + 1),
    ],
  };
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
 * A mute flushes the caption before releasing capture, so the adapter receives
 * the visible answer before the microphone stops. The caller decides what a
 * failed flush means; the helper only reports it and never replays the answer.
 * Capture is released only after the flush succeeds.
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
 * What tapping the microphone control means. A failed answer is never replayed,
 * so there is no retained-answer resume: a live microphone stops and submits
 * what is on screen, and an off microphone starts fresh capture.
 */
export type MicTapAction = "stop" | "start";

export function micTapAction(input: { micOn: boolean }): MicTapAction {
  return input.micOn ? "stop" : "start";
}

/* -------------------------------------------------------------------------- */
/* Instant microphone toggling                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Whether a settling microphone operation may still write the visible state.
 * The button follows the candidate's last tap, so an enable or mute that a
 * newer tap has superseded must not revert, re-light or re-error the control.
 */
export type MicTapSettlement = "applied" | "superseded";

export function micTapSettlement(input: {
  tapEpoch: number;
  currentEpoch: number;
  mounted: boolean;
}): MicTapSettlement {
  return input.mounted && input.tapEpoch === input.currentEpoch
    ? "applied"
    : "superseded";
}

/**
 * The visible state after a provider enable fails. The candidate tapped the
 * microphone on, so a failure rolls the button back to off and reports the
 * existing microphone message. A superseded attempt reports nothing: its tap
 * already lost, and the room does not flash an error for a state the candidate
 * no longer asked for. There is no answer retry here; the microphone toggle is
 * not a submission.
 */
export function micEnableFailureState(input: {
  tapEpoch: number;
  currentEpoch: number;
  mounted: boolean;
  message: string;
}): { micOn: false; retryable: true; error: string } | null {
  if (micTapSettlement(input) === "superseded") return null;
  return { micOn: false, retryable: true, error: input.message };
}

/**
 * Whether a stale enable continuation must stop provider capture itself. A
 * mute tapped while the enable ran owns the flush and the stop: stopping first
 * would let the flush race a closed capture and lose the submit. With no mute
 * pending (completion, unmount, a newer enable) the stale continuation stops
 * the capture it opened so it is never left running.
 */
export function staleEnableStopsCapture(input: {
  mutePending: boolean;
}): boolean {
  return !input.mutePending;
}

export type MicOperationKind = "enable" | "mute";



/**
 * One queued microphone operation. The visible state is published by the tap
 * before `run` is queued, so the queue never gates the button.
 */
export interface MicOperation {
  kind: MicOperationKind;
  run: () => Promise<void>;
  /**
   * Release tap-time resources (the level context and its permission request)
   * when a later operation replaces this one before it starts.
   */
  discard?: () => void;
}

export interface MicOperationQueue {
  run(operation: MicOperation): void;
  /** True while an operation is running. Diagnostics and tests only. */
  readonly running: boolean;
  /** Operations waiting behind the running one. Tests only. */
  readonly pendingCount: number;
}

/**
 * Serialize provider microphone work so rapid taps cannot interleave two
 * `setMic` calls, while still ending in the last requested state.
 *
 * - Only one operation runs at a time.
 * - At most one enable waits: a newer enable replaces it, because the earlier
 *   enable describes a state the candidate already left.
 * - A mute is never dropped by a later enable. Muting is the submit gesture,
 *   so the flush it owns must still run once; the enable simply waits behind it.
 * - A mute supersedes a waiting enable: the candidate is now off, and opening
 *   capture only to close it again would submit nothing.
 */
export function createMicOperationQueue(): MicOperationQueue {
  let running = false;
  const pending: MicOperation[] = [];

  const discardPending = (kind: MicOperationKind) => {
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      if (pending[index].kind !== kind) continue;
      const [dropped] = pending.splice(index, 1);
      dropped.discard?.();
    }
  };

  const drain = async () => {
    running = true;
    while (pending.length > 0) {
      const operation = pending.shift();
      if (!operation) break;
      try {
        await operation.run();
      } catch {
        // Each operation reports its own failure through the visible error.
      }
    }
    running = false;
  };

  return {
    get running() {
      return running;
    },
    get pendingCount() {
      return pending.length;
    },
    run(operation) {
      // A newer enable or mute always supersedes a waiting enable.
      discardPending("enable");
      if (operation.kind === "mute") discardPending("mute");
      pending.push(operation);
      if (!running) void drain();
    },
  };
}

/**
 * Auto-enable the microphone once, after the room is ready and only when the
 * waiting room stored an unmuted choice. An explicit tap always wins, and a
 * finished, finishing or failed room never opens capture by itself.
 */
export function shouldAutoEnableMic(input: {
  initialMicOn: boolean;
  userTapped: boolean;
  alreadyApplied: boolean;
  roomReady: boolean;
  roomClosed: boolean;
  completionRunning: boolean;
  completionFailed: boolean;
}): boolean {
  return (
    input.initialMicOn &&
    !input.userTapped &&
    !input.alreadyApplied &&
    input.roomReady &&
    !input.roomClosed &&
    !input.completionRunning &&
    !input.completionFailed
  );
}

/**
 * Whether a typed answer may be submitted. The input is already disabled while
 * the plan is saving, so this is defence in depth for a submission that races
 * that state change (or is triggered programmatically).
 */
export function typedSubmitAllowed(input: {
  typedLocked: boolean;
  closed: boolean;
  persisted: boolean;
  completionRunning: boolean;
  completionFailed: boolean;
}): boolean {
  return (
    !input.typedLocked &&
    !input.closed &&
    !input.persisted &&
    !input.completionRunning &&
    !input.completionFailed
  );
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
 * refused the answer, so the room stays open to report that it was not saved.
 * Treating it as settled would silently save without it.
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
  /** Keep the room open so the unsaved answer can be reported. */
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

export interface FlushRejectionRecovery {
  /**
   * Completion-only action for a plan that was already ready to save. It runs
   * `beginCompletion()` again, which never resubmits audio: the rejected flush
   * is gone and the answer is reported as not saved. Null while the plan is not
   * ready, because there is nothing to save yet.
   */
  action: RetryAction | null;
  retryable: boolean;
}

/**
 * A rejected mute flush aborts the save so the room can report the lost answer.
 * When the plan was already ready (`readyToFinish`), aborting without an action
 * leaves the candidate unable to persist it at all: the only remaining work is
 * completion, not the answer. Install a save-only retry in that case. The answer
 * itself is never retried or replayed.
 */
export function flushRejectionRecovery(input: {
  planReady: boolean;
}): FlushRejectionRecovery {
  return input.planReady
    ? { action: { type: "complete" }, retryable: true }
    : { action: null, retryable: false };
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

function requestLevelStream(deviceId?: string | null): Promise<MediaStream> | null {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return null;
  }
  try {
    const audio: MediaTrackConstraints | true = deviceId
      ? { deviceId: { exact: deviceId } }
      : true;
    return navigator.mediaDevices.getUserMedia({ audio });
  } catch {
    return null;
  }
}

/**
 * Release a level context and permission stream that was created on a tap but
 * will not be monitored: the enable it belonged to was superseded, failed, or
 * a later tap replaced it before it ran.
 */
function releaseMicLevel(
  ctx: AudioContext | null,
  stream: Promise<MediaStream> | null,
): void {
  closeMicAudioContext(ctx);
  if (!stream) return;
  void stream
    .then((media) => media.getTracks().forEach((track) => track.stop()))
    .catch(() => undefined);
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

/**
 * Retries that do not resend a candidate answer. A rejected typed or spoken
 * answer is reported as not saved and its words are restored; it is never
 * replayed later. Only room start/rejoin and saving the plan are retryable,
 * plus the microphone/capture operations below that do not post a turn.
 */
export type RetryAction =
  | { type: "start" }
  | { type: "setMic"; on: boolean }
  | { type: "releaseCapture" }
  | { type: "complete" }
  | { type: "finish" };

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
 * The room has not opened yet. A commit cannot reach a transport that is still
 * connecting or has already failed to connect, so a rejection in this state is
 * about the room, not the answer.
 */
export function isStartupFailureStatus(
  status: ConversationStatus,
): boolean {
  return status === "connecting" || status === "idle";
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
 * What a failed mute flush leaves for the candidate. No answer failure is
 * retryable: a stale answer can never be stored, and a transient failure is
 * reported as not saved rather than replayed. The words are restored by the
 * hook; `action` stays null for every answer outcome so the UI cannot offer a
 * resend.
 */
export interface MuteFlushFailure {
  /** Always null: an answer is never retried. */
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
    action: null,
    retryable: false,
    message: "Your answer was not saved.",
  };
}

/**
 * What a rejected commit may do to the room. A rejected answer is never
 * retried, typed or spoken. The words are restored instead: a typed answer to
 * the draft, a spoken answer to the caption. A cancelled turn also restores the
 * typed draft but must not replace the disconnect error the room already shows.
 */
export function commitRejectionEffect(input: {
  source: TurnSource;
  cancelled: boolean;
}): {
  restoreTypedDraft: boolean;
  restoreCaption: boolean;
} {
  if (input.cancelled) {
    return {
      restoreTypedDraft: input.source === "typed",
      restoreCaption: false,
    };
  }
  return {
    restoreTypedDraft: input.source === "typed",
    restoreCaption: input.source === "voice",
  };
}

/**
 * Whether the room is still in the startup-failure state: it has not opened and
 * an error already armed a start retry. A commit rejection in this state is a
 * consequence of the failed opening, so it must not replace the start retry
 * with a dead-end answer error. Once the room has opened, the same rejection is
 * an ordinary answer failure with no retry.
 */
export function startupFailureActive(input: {
  adapterStatus: ConversationStatus;
  roomRetryable: boolean;
  failedAction: RetryAction | null;
  /**
   * Whether the opening turn was ever delivered. The adapter can publish a
   * fatal status error before the overlapping submit's rejection reaches the
   * hook, so the status alone cannot tell "never opened" from "opened, then
   * failed". Until an opening/reply has been seen, a rejection belongs to the
   * connection and the start retry must survive.
   */
  openingSettled: boolean;
}): boolean {
  if (input.openingSettled) return false;
  // A status error before the opening means the connection died mid-open, even
  // when the submit's rejection arrives before the error event's retry state.
  if (input.adapterStatus === "error") return true;
  return (
    isStartupFailureStatus(input.adapterStatus) &&
    (input.roomRetryable || input.failedAction?.type === "start")
  );
}

export interface CommitRejectionRecovery {
  /** Publish the rejection. A cancelled turn keeps the disconnect error. */
  report: boolean;
  retryable: boolean;
  /** Re-arm the start retry; the answer is never resent. */
  retryStart: boolean;
}

export function commitRejectionRecovery(input: {
  cancelled: boolean;
  adapterStatus: ConversationStatus;
  roomRetryable: boolean;
  failedAction: RetryAction | null;
  openingSettled: boolean;
}): CommitRejectionRecovery {
  if (input.cancelled) {
    return { report: false, retryable: false, retryStart: false };
  }
  if (startupFailureActive(input)) {
    return { report: true, retryable: true, retryStart: true };
  }
  return { report: true, retryable: false, retryStart: false };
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
  typedLocked: boolean;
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
  typedLocked: false,
  overlayOpen: false,
};

/* -------------------------------------------------------------------------- */
/* Hook                                                                        */
/* -------------------------------------------------------------------------- */

export function useConversationRoom({
  adapter,
  script,
  candidateName,
  initialMicOn = false,
  micDeviceId,
}: {
  adapter: ConversationAdapter;
  script: ConversationScript;
  candidateName: string | null;
  /**
   * Microphone chosen in the waiting room. Applied to the level monitor so the
   * pulse follows the same device the transport records; an unknown or missing
   * id falls back to the browser default.
   */
  micDeviceId?: string | null;
  /**
   * Start capture once the room is ready, without a tap. Set from the
   * waiting-room microphone choice; an explicit tap always wins, and this never
   * opens capture after completion or rejoin failure.
   */
  initialMicOn?: boolean;
}): ConversationRoomView {
  const [view, setView] = useState<RoomState>(INITIAL_STATE);
  // Provider microphone work is serialized so rapid taps cannot interleave,
  // while the visible state still flips on the tap itself.
  const [micQueue] = useState(createMicOperationQueue);

  const mountedRef = useRef(false);
  const viewRef = useRef<RoomState>(INITIAL_STATE);
  const typedDraftRef = useRef("");
  const speakingRef = useRef(false);
  const micOnRef = useRef(false);
  const micBusyRef = useRef(false);
  const micEpochRef = useRef(0);
  // The candidate tapped the microphone: the stored preference must not
  // override that decision later in the room.
  const userTappedMicRef = useRef(false);
  // The stored preference is applied at most once per connection attempt.
  const autoMicAppliedRef = useRef(false);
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
   * The captions voice answers were submitted from, one record per submission.
   * A composed adapter commits with its submission key, so the commit clears the
   * screen by the caption recorded here instead of the id on the event. Keeping
   * every pending record means an earlier answer's commit cannot consume a newer
   * answer's caption.
   */
  const submittedCaptionsRef = useRef<SubmittedCaptionRecord[]>([]);
  // The plan asked to finish. A mute flush that rejects during completion must
  // still leave a way to save the ready plan.
  const readyToFinishRef = useRef(false);
  // The greeting and first question have been delivered. Until then a submit
  // rejection is a connection failure, not an answer failure.
  const openingSettledRef = useRef(false);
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
    // Typing is over once the plan starts saving, including a save that fails
    // and waits for an explicit retry. Only an aborted save unlocks it below.
    update({ typedLocked: true });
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
      // would drop it, so the save is aborted and the room stays open. The
      // answer is not retried: its caption is restored and the loss is reported.
      completionRunningRef.current = false;
      micBusyRef.current = false;
      const lostCaption =
        submittedCaptionsRef.current[submittedCaptionsRef.current.length - 1]
          ?.text ?? "";
      submittedCaptionsRef.current = [];
      // A plan that was already ready still needs a way to be saved. The recovery
      // action runs completion only: it never resubmits audio.
      const recovery = flushRejectionRecovery({
        planReady: readyToFinishRef.current,
      });
      failedActionRef.current = recovery.action;
      lastActionRef.current = recovery.action;
      update({
        completion: "idle",
        typedLocked: false,
        micOn: false,
        micBusy: false,
        micLevel: 0,
        isUserSpeaking: false,
        retryable: recovery.retryable,
        error: "Your answer was not saved.",
        ...(lostCaption && !viewRef.current.candidateCaption.trim()
          ? { candidateCaption: lostCaption }
          : {}),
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
        try {
          await adapter.commitTurn(text, source);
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
          const recovery = commitRejectionRecovery({
            cancelled,
            adapterStatus: viewRef.current.adapterStatus,
            roomRetryable: viewRef.current.retryable,
            failedAction: failedActionRef.current,
            openingSettled: openingSettledRef.current,
          });
          if (recovery.report) {
            // An answer failure is never replayed. A rejection while the room
            // still failed to open is a consequence of that failure: keep the
            // start retry visible instead of replacing it with a dead-end answer
            // error. The typed words are restored below either way.
            if (recovery.retryStart) {
              failedActionRef.current = { type: "start" };
              lastActionRef.current = { type: "start" };
            }
            update({
              retryable: recovery.retryable,
              ...(recovery.retryStart && viewRef.current.error !== null
                ? {}
                : {
                    error: messageFrom(
                      cause,
                      source === "typed"
                        ? "Your typed answer was not saved."
                        : "Your spoken answer was not saved.",
                    ),
                  }),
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
          if (
            event.status === "ready" ||
            event.status === "listening" ||
            event.status === "speaking" ||
            event.status === "thinking"
          ) {
            // The room is live; a later rejection is an answer failure.
            openingSettledRef.current = true;
          }
          update({ adapterStatus: event.status });
          if (event.status === "done") {
            update({ adapterDone: true, rejoinRequired: false });
            void beginCompletion();
          }
          break;
        }
        case "opening": {
          // The adapter delivered the opening: from here a rejection is about
          // the answer, not the connection.
          openingSettledRef.current = true;
          const text = event.text.trim();
          if (text) {
            appendLine({ speaker: "interviewer", text, final: true });
          }
          break;
        }
        case "reply": {
          openingSettledRef.current = true;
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
              submittedCaptionsRef.current = noteSubmittedCaption(
                submittedCaptionsRef.current,
                { text, itemId: event.itemId ?? null },
              );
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
            // One record per submission: the commit consumes only the caption it
            // finalized, so an older answer settling cannot wipe a newer partial
            // that is still posting. An unrelated commit consumes nothing.
            const consumed = consumeSubmittedCaption({
              records: submittedCaptionsRef.current,
              active: {
                text: viewRef.current.candidateCaption,
                itemId: captionItemIdRef.current,
              },
              committed: { text: event.text, id: event.id },
            });
            submittedCaptionsRef.current = consumed.remaining;
            if (consumed.owned) {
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
          readyToFinishRef.current = true;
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
          const startupFailed = isStartupFailureStatus(
            viewRef.current.adapterStatus,
          );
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
          const retained = answerDraftAfterError({
            unsavedText: event.error.unsavedText,
            currentDraft: typedDraftRef.current,
          });
          typedDraftRef.current = retained.draft;
          update({
            typedDraft: retained.draft,
            retryable: action !== null,
            // Sticky until a start attempt or `done`: once the room is gone,
            // later errors from teardown must not hide the rejoin affordance.
            // A done/closed room never asks to rejoin.
            rejoinRequired:
              !viewRef.current.adapterDone &&
              !closedRef.current &&
              (requiresRejoin(event.error) ||
                viewRef.current.rejoinRequired),
            error: unsavedAnswerNotice(retained.unsavedText, event.error.message),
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
        // A new attempt has not opened yet: a rejection while it is starting
        // belongs to the connection, not to an answer.
        openingSettledRef.current = false;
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
        // A start that failed because the transport was already disposed (or
        // the session now answers 404) cannot be retried in place: only a
        // fresh adapter can reconnect, so offer the rejoin affordance.
        const code = adapterErrorCode(cause);
        const needsRejoin = code
          ? requiresRejoin({ code, retryable: true })
          : false;
        update({
          retryable: !needsRejoin,
          rejoinRequired: needsRejoin || viewRef.current.rejoinRequired,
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

  const enableMic = useCallback(
    async (
      epoch: number,
      action: RetryAction,
      levelCtx: AudioContext | null,
      levelStream: Promise<MediaStream> | null,
    ) => {
      // A newer tap or completion may have claimed the microphone while this
      // enable waited behind another operation. Never open capture for an
      // intent that no longer describes the button.
      if (
        micTapSettlement({
          tapEpoch: epoch,
          currentEpoch: micEpochRef.current,
          mounted: mountedRef.current,
        }) === "superseded"
      ) {
        releaseMicLevel(levelCtx, levelStream);
        return;
      }

      let enabling: Promise<void> | null = null;
      try {
        enabling = adapter.setMic(true);
        micEnableRef.current = enabling;
        await enabling;
        if (
          micTapSettlement({
            tapEpoch: epoch,
            currentEpoch: micEpochRef.current,
            mounted: mountedRef.current,
          }) === "superseded"
        ) {
          // Completion, an unmount or a newer mute already owns the microphone.
          // `setMic(false)` can finalize and submit audio captured after the
          // save began, so it must never run from a stale continuation. A
          // pending mute flushes and stops capture itself; without one the
          // capture this call opened is stopped here.
          if (staleEnableStopsCapture({ mutePending: mutePendingRef.current })) {
            void adapter.stopCapture().catch(() => undefined);
          }
          releaseMicLevel(levelCtx, levelStream);
          return;
        }
        micOnRef.current = true;
        update({ micOn: true });
        if (levelCtx && levelStream) {
          startMicLevel(epoch, levelCtx, levelStream);
        } else {
          releaseMicLevel(levelCtx, levelStream);
        }
      } catch (cause) {
        releaseMicLevel(levelCtx, levelStream);
        // A superseded enable reports nothing: the candidate already tapped to
        // a state this failure no longer describes.
        const failure = micEnableFailureState({
          tapEpoch: epoch,
          currentEpoch: micEpochRef.current,
          mounted: mountedRef.current,
          message: messageFrom(
            cause,
            "Microphone access was denied. Type your answer below instead.",
          ),
        });
        if (failure === null) return;
        micOnRef.current = false;
        failedActionRef.current = action;
        update(failure);
      } finally {
        // No longer pending once it settled; a later completion must stop the
        // capture this enable left open, not wait for this call again.
        if (enabling !== null && micEnableRef.current === enabling) {
          micEnableRef.current = null;
        }
      }
    },
    [adapter, startMicLevel, update],
  );

  const startMic = useCallback(() => {
    if (micBusyRef.current) return;
    const epoch = micEpochRef.current + 1;
    micEpochRef.current = epoch;
    const start = micStartState({
      lastAction: lastActionRef.current,
      failedAction: failedActionRef.current,
      error: viewRef.current.error,
    });
    const action: RetryAction = start.saveAction ?? { type: "setMic", on: true };
    lastActionRef.current = action;
    failedActionRef.current = start.saveAction;
    // The button follows the tap, not the provider: show the microphone on now
    // and let the enable run in the background. `micBusy` is deliberately not
    // set, so the shell never renders a "starting" spinner for a plain toggle.
    micOnRef.current = true;
    update({ micOn: true, error: start.error, retryable: start.retryable });

    // The level context and permission request start on the click (mobile
    // Safari requires the user gesture) and are handed to the queued enable. A
    // later tap that replaces the queued enable releases them untouched.
    const levelCtx = createMicAudioContext();
    const levelStream = requestLevelStream(micDeviceId);
    micQueue.run({
      kind: "enable",
      run: () => enableMic(epoch, action, levelCtx, levelStream),
      discard: () => releaseMicLevel(levelCtx, levelStream),
    });
  }, [enableMic, micDeviceId, micQueue, update]);

  const muteMic = useCallback(
    async (
      epoch: number,
      bufferedText: string,
      submittedCaption: { text: string; itemId: string | null } | null,
    ) => {
      const plan = nextMicAction({
        micOn: true,
        bufferedCaption: bufferedText,
      });

      let failure:
        | { kind: "answer"; message: string }
        | { kind: "release"; cause: unknown }
        | null = null;

      // Muting is a submit gesture: flush the words the provider already heard
      // before capture stops. An empty caption is a no-op, not an error.
      if (plan.kind === "stop" && plan.flush) {
        // The visible caption is the submission's identity. Record it before the
        // adapter can finalize a longer turn, so the commit can clear exactly the
        // line the candidate is watching. Each mute adds its own record: an
        // earlier answer may still be posting when this one is muted.
        if (submittedCaption) {
          submittedCaptionsRef.current = noteSubmittedCaption(
            submittedCaptionsRef.current,
            submittedCaption,
          );
        }
        const outcome = await flushThenReleaseCapture({
          flushSpoken: () => trackFlush(adapter.flushSpoken()),
          stopCapture: () => adapter.stopCapture(),
        });
        if (outcome.flushError !== null) {
          const flushFailure = muteFlushFailure(outcome.flushError);
          failure = { kind: "answer", message: flushFailure.message };
          // No replay is offered. Release provider capture best-effort so the
          // room does not keep a retained capture session alive.
          if (submittedCaption) {
            submittedCaptionsRef.current = forgetSubmittedCaption(
              submittedCaptionsRef.current,
              submittedCaption,
            );
          }
          void adapter.stopCapture().catch(() => undefined);
          if (
            submittedCaption &&
            !viewRef.current.candidateCaption.trim()
          ) {
            captionItemIdRef.current = submittedCaption.itemId;
            update({ candidateCaption: submittedCaption.text });
          }
        } else if (outcome.stopError !== null) {
          // The answer reached the server. Only releasing capture is left; mute
          // would submit the same answer a second time.
          failure = { kind: "release", cause: outcome.stopError };
        }
      } else {
        try {
          // The empty-caption mute still calls setMic(false), which may upload
          // and post inside that call. Completion must be able to wait for it.
          await trackFlush(adapter.setMic(false));
        } catch {
          failure = { kind: "answer", message: "Your answer was not saved." };
          void adapter.stopCapture().catch(() => undefined);
        }
      }

      // Only the mute that set the marker may clear it. A superseded mute
      // settles later too, and must leave a newer mute's marker alone.
      const settledMute = muteAfterSettle({
        ownerEpoch: muteOwnerEpochRef.current,
        settlingEpoch: epoch,
      });
      muteOwnerEpochRef.current = settledMute.ownerEpoch;
      mutePendingRef.current = settledMute.pending;
      if (
        micTapSettlement({
          tapEpoch: epoch,
          currentEpoch: micEpochRef.current,
          mounted: mountedRef.current,
        }) === "superseded"
      ) {
        return;
      }

      stopMicLevel();
      micOnRef.current = false;

      if (failure) {
        if (failure.kind === "answer") {
          // The answer is lost. It is never replayed, but the room reports that
          // plainly and the caption restoration above keeps the words visible.
          // A ready plan can already have installed a completion-only save while
          // this flush was settling. That action is not the replayed answer, so
          // the mute cleanup must not remove it.
          const saveAction =
            failedActionRef.current?.type === "complete"
              ? failedActionRef.current
              : null;
          failedActionRef.current = saveAction;
          lastActionRef.current = saveAction;
          update({
            micOn: false,
            isUserSpeaking: false,
            micLevel: 0,
            retryable: saveAction !== null,
            error: failure.message,
          });
          return;
        }
        // The answer reached the server; only the capture release failed. This is
        // a microphone operation, not an answer resend.
        failedActionRef.current = { type: "releaseCapture" };
        update({
          micOn: false,
          isUserSpeaking: false,
          micLevel: 0,
          retryable: true,
          error: messageFrom(
            failure.cause,
            "The microphone could not be stopped.",
          ),
        });
        return;
      }
      update({ micOn: false, isUserSpeaking: false, micLevel: 0 });
    },
    [adapter, stopMicLevel, trackFlush, update],
  );

  const stopMic = useCallback(() => {
    if (micBusyRef.current) return;
    // Capture the answer identity on the tap: the mute submits what the
    // candidate is looking at now, even if the queued work starts later.
    const bufferedText = viewRef.current.candidateCaption.trim();
    const submittedCaption = bufferedText
      ? {
          text: viewRef.current.candidateCaption,
          itemId: captionItemIdRef.current,
        }
      : null;
    const epoch = micEpochRef.current + 1;
    micEpochRef.current = epoch;
    // A mute owns the microphone from the tap on: a typed discard that overlaps
    // it must not report the microphone on again when the discard resolves.
    mutePendingRef.current = true;
    muteOwnerEpochRef.current = epoch;
    // A mute is an answer submission, never a retry point. Drop any earlier
    // action so an adapter failure during the flush cannot surface one.
    lastActionRef.current = null;
    failedActionRef.current = null;
    // Visible off immediately, including the local level tap. The flush and the
    // provider release run in the background and never gate the button.
    micOnRef.current = false;
    stopMicLevel();
    update({ micOn: false, micLevel: 0, isUserSpeaking: false });
    micQueue.run({
      kind: "mute",
      run: () => muteMic(epoch, bufferedText, submittedCaption),
    });
  }, [micQueue, muteMic, stopMicLevel, update]);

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
    // An explicit tap is the candidate's decision: the stored waiting-room
    // preference must never override it later.
    userTappedMicRef.current = true;
    const tap = micTapAction({ micOn: micOnRef.current });
    if (tap === "stop") {
      stopMic();
    } else {
      startMic();
    }
  }, [startMic, stopMic]);

  const submitTyped = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      if (
        !typedSubmitAllowed({
          typedLocked: viewRef.current.typedLocked,
          closed: closedRef.current,
          persisted: persistedRef.current,
          completionRunning: completionRunningRef.current,
          completionFailed: completionFailedRef.current,
        })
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
        const discardedCaption = {
          text: viewRef.current.candidateCaption,
          itemId: captionItemIdRef.current,
        };
        captionItemIdRef.current = null;
        submittedCaptionsRef.current = forgetSubmittedCaption(
          submittedCaptionsRef.current,
          discardedCaption,
        );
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
      case "setMic":
        if (action.on) void startMic();
        else void stopMic();
        break;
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
    retryStart,
    startMic,
    stopMic,
    stopMicLevel,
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

  // Apply the waiting-room microphone choice once the room is ready. It goes
  // through the same instant-state path as a tap (visible on first, provider
  // enable in the background), so a slow provider never shows "starting". An
  // explicit tap, a finished room and a failed room all suppress it.
  useEffect(() => {
    const roomReady =
      view.adapterStatus === "ready" ||
      view.adapterStatus === "listening" ||
      view.adapterStatus === "thinking" ||
      view.adapterStatus === "speaking";
    if (
      !shouldAutoEnableMic({
        initialMicOn,
        userTapped: userTappedMicRef.current,
        alreadyApplied: autoMicAppliedRef.current,
        roomReady,
        roomClosed: closedRef.current,
        completionRunning: completionRunningRef.current,
        completionFailed: completionFailedRef.current,
      })
    ) {
      return;
    }
    autoMicAppliedRef.current = true;
    startMic();
  }, [initialMicOn, startMic, view.adapterStatus]);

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
      submittedCaptionsRef.current = [];
      readyToFinishRef.current = false;
      openingSettledRef.current = false;
      speakingRef.current = false;
      micOnRef.current = false;
      micBusyRef.current = false;
      micEnableRef.current = null;
      // A new connection attempt may apply the stored preference again, but
      // only while the candidate has not tapped the control.
      autoMicAppliedRef.current = false;
      flushInFlightRef.current = null;
      mutePendingRef.current = false;
      muteOwnerEpochRef.current = null;
      discardRestartRef.current = null;
      flushFencedRef.current = false;
      completionRunningRef.current = false;
      completionFailedRef.current = false;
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
    typedLocked: view.typedLocked,
    setTypedDraft,
    onToggleMute,
    submitTyped,
    retry: view.error !== null && view.retryable ? retryAction : null,
    rejoinRequired: view.rejoinRequired,
    finish,
  };
}
