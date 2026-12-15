"use client";

/**
 * @deprecated Superseded by the shared conversation core: `useConversationRoom`
 * with the composed adapter, rendered through `ConversationShell`. Kept
 * temporarily as a reference implementation for the behaviour it encoded (mute
 * submits, half-duplex capture, opening turn, turn ordering). Nothing in the app
 * imports it any more; its own tests still exercise it. Do not add features
 * here - fix the core instead, or the two rooms can drift again.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { PhoneOff } from "lucide-react";
import {
  GenerationConfirmation,
  type ConfirmableConfig,
} from "@/components/interview/GenerationConfirmation";
import type { VoiceRoomShellProps } from "@/components/interview/VoiceRoomShell";
import { useStreamingAudio } from "@/components/interview/use-streaming-audio";
import {
  assertPcmUploadOk,
  createBoundedPcmUploader,
  mergePcmBase64,
} from "@/lib/interview/interview-room/pcm-upload";
import { ASR_SETUP_REQUIRED } from "@/lib/interview/labels";
import {
  createOrderedWindowDeliverer,
  recorderWindowMime,
  startPcmRelay,
  toBase64,
} from "@/lib/interview/planner/audio-capture";
import {
  completeComposedGeneration,
  postComposedTurn,
  postJson,
  startComposedGeneration,
  type AgentResult,
  type ApiError,
  type ChatMessage,
  type ComposedAsrMode,
} from "@/lib/interview/planner/composed-turn";
import {
  canCommitDecisiveDraft,
  createFinalRevisionTracker,
  type FinalRevisionTracker,
} from "@/lib/interview/planner/final-revision";
import {
  clearPendingQuietGrace,
  createQuietCommitter,
  nextDraftText,
  type QuietCommitter,
} from "@/lib/interview/planner/quiet-committer";
import {
  plannerConversationLines,
  plannerTranscriptLines,
} from "@/lib/interview/planner/transcript-lines";
import {
  keepFailedAnswer,
  shouldSubmitBatchWindow,
} from "@/lib/interview/planner/composed-planner-state";
import {
  playComposedStream,
  releaseUnaryPlayback,
  requestComposedSpeech,
} from "@/lib/interview/planner/composed-speech";
import { shouldReloadRestoredPlanner } from "@/lib/interview/planner/page-restore";

export interface DecisiveDraftSplit {
  /** Text this decision evaluated; never includes post-boundary speech. */
  commit: string;
  /** Words spoken after the boundary; they belong to the next utterance. */
  leftover: string;
}

/**
 * Bind a decisive reply to the draft snapshot captured at its revision's
 * boundary. The provider can push a `transcript` for the candidate's next
 * segment while the decision is still pending; those newer words must not be
 * submitted as the earlier answer. Split them off so they stay available for
 * the next revision.
 */
export interface QueuedTurnSnapshot {
  /** The answer to submit once the in-flight turn settles. */
  text: string;
  /**
   * Identity of the draft capture the candidate had on screen when this answer
   * was queued, or null when no draft was live. Text is deliberately not an
   * identity: answering two questions "Yes" is two different utterances.
   */
  captureAtQueue: number | null;
}

/**
 * A queued answer starts only after the in-flight request settles, so the
 * candidate may have spoken a newer segment in the meantime. A queued start may
 * clear only the draft capture it saw when queued: a later capture (and its
 * grace timer) belongs to the next utterance and must survive, even when its
 * text happens to match the queued answer.
 */
export function shouldPreserveNewerDraft(
  liveDraft: string,
  liveCapture: number,
  queued: QueuedTurnSnapshot | null,
): boolean {
  if (!queued) return false;
  if (!liveDraft.trim()) return false;
  if (queued.captureAtQueue === null) return true;
  return liveCapture !== queued.captureAtQueue;
}

export interface DeferredQueuedTurn {
  /**
   * The accepted answer to start now, ahead of the newer turn, or null when an
   * earlier delivery already reserved a head and this turn only extends the
   * queue behind it.
   */
  head: QueuedTurnSnapshot | null;
  /** The queue that remains, with the newer turn at its end. */
  remaining: QueuedTurnSnapshot[];
}

/**
 * Accepted answers must be delivered in order. A setup-save failure can leave
 * one queued while the planner is idle again; when a newer turn arrives it
 * takes its place behind the accepted answer instead of running first.
 *
 * `scheduledHead` is the head an earlier delivery already handed to a start.
 * Consecutive batch windows can drain in one tick, so later deliveries arrive
 * before that start runs. They must extend the queue instead of deferring the
 * same head again, which would put them ahead of answers accepted earlier.
 */
export function deferBehindQueuedTurns(
  pending: QueuedTurnSnapshot[],
  incoming: QueuedTurnSnapshot,
  scheduledHead: QueuedTurnSnapshot | null = null,
): DeferredQueuedTurn | null {
  if (scheduledHead) return { head: null, remaining: [...pending, incoming] };
  if (pending.length === 0) return null;
  return { head: pending[0], remaining: [...pending.slice(1), incoming] };
}

/**
 * Apply the start-of-turn draft policy. Cancelling the pending grace is part of
 * the decision (not the caller's): a queued start that preserves a newer draft
 * must leave that draft's timer armed, or its words would never be submitted.
 */
export function beginTurnDraft(options: {
  liveDraft: string;
  liveCapture: number;
  queued: QueuedTurnSnapshot | null;
  cancelGrace: () => void;
}): boolean {
  const preserve = shouldPreserveNewerDraft(
    options.liveDraft,
    options.liveCapture,
    options.queued,
  );
  if (!preserve) options.cancelGrace();
  return preserve;
}

/**
 * A spoken answer that failed while the candidate was already typing a newer
 * answer is retained by submission identity. Text is not an identity: the same
 * words can legitimately answer two questions, and two failures must both stay
 * retryable instead of the later one replacing the earlier one.
 */
export interface FailedSpokenAnswer {
  /** Identity of the submission attempt that failed. */
  id: number;
  text: string;
}

/** Add a failed answer without discarding existing unresolved retries. */
export function addFailedSpokenAnswer(
  current: FailedSpokenAnswer[],
  answer: FailedSpokenAnswer,
): FailedSpokenAnswer[] {
  return current.some((entry) => entry.id === answer.id)
    ? current.map((entry) => (entry.id === answer.id ? answer : entry))
    : [...current, answer];
}

/**
 * A success clears only the failed answer it retried. An unrelated answer must
 * not discard the others: those words are neither in the transcript nor
 * recoverable elsewhere.
 */
export function removeFailedSpokenAnswer(
  current: FailedSpokenAnswer[],
  retriedId: number | null,
): FailedSpokenAnswer[] {
  if (retriedId === null) return current;
  return current.filter((entry) => entry.id !== retriedId);
}

/** The retry control targets the most recent unresolved answer. */
export function latestFailedSpokenAnswer(
  current: FailedSpokenAnswer[],
): FailedSpokenAnswer | null {
  return current.length > 0 ? current[current.length - 1] : null;
}

export function splitDecisiveDraft(
  currentDraft: string,
  snapshot: string | null,
): DecisiveDraftSplit {
  const current = currentDraft.trim();
  // No boundary snapshot means the decision has no draft it may claim.
  if (snapshot === null) return { commit: "", leftover: current };
  const decided = snapshot.trim();
  if (!decided) return { commit: "", leftover: current };
  if (current === decided) return { commit: decided, leftover: "" };
  if (current.startsWith(decided)) {
    const rest = current.slice(decided.length);
    if (rest === "" || /^[\s\p{P}]/u.test(rest)) {
      const leftover = rest.replace(/^[\s\p{P}]+/u, "").trim();
      // A punctuation-only refinement is still the same answer, not new words.
      return {
        commit: decided,
        leftover: /[\p{L}\p{N}]/u.test(leftover) ? leftover : "",
      };
    }
  }
  // The draft no longer starts with the snapshot: keep all of it for the next
  // utterance instead of submitting unrelated text under this decision.
  return { commit: decided, leftover: current };
}

/**
 * A revision-bound "keep the turn open" partial refreshes the quiet grace, but
 * it can arrive after the provider already pushed the NEXT segment's transcript
 * (the server's final for that segment has not run yet, so the revision still
 * matches). Its text is then only the earlier segment, which the fixed boundary
 * prefix already contains, and applying it would shrink the visible draft back
 * to older words and commit them. Keep the newer text: a partial may extend or
 * revise the draft, but never truncate it to a prefix of what is on screen.
 */
export function mergeOpenTurnPartial(currentDraft: string, incomingPartial: string): string {
  const incoming = incomingPartial.trim();
  const current = currentDraft.trim();
  if (current && incoming.length < current.length && current.startsWith(incoming)) {
    return current;
  }
  return incoming;
}

/**
 * Drop the caption mirror once its words are consumed as an answer. Only the
 * consumed answer may go: speech that arrived while the turn was in flight
 * belongs to the next utterance and must stay recoverable when the candidate
 * mutes. A stale mirror would otherwise re-insert the answer that was just
 * submitted into the now-empty typed field.
 */
export function clearConsumedCaption(caption: string, consumed: string): string {
  const live = caption.trim();
  const answer = consumed.trim();
  if (!live) return "";
  if (!answer) return live;
  if (live === answer) return "";
  // A decisive commit uses the boundary snapshot, so the caption can carry
  // trailing punctuation that the committed answer does not.
  if (live.startsWith(answer) && /^[\s\p{P}]+$/u.test(live.slice(answer.length))) return "";
  return live;
}

/** Root-mean-square level at or above this counts as microphone speech. */
export const MIC_SPEAKING_RMS = 0.02;
/** The speaking pulse outlives the last loud window by this long (400–600 ms). */
export const MIC_SPEAKING_HOLD_MS = 500;
/** How often the analyser is sampled while the microphone is live. */
export const MIC_LEVEL_SAMPLE_MS = 100;
/** Samples per analyser read: ~32 ms at 16 kHz, enough for a speech envelope. */
const MIC_ANALYSER_FFT_SIZE = 512;

/** RMS amplitude of one captured time-domain window. */
export function computeMicRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export interface MicSpeakingGate {
  /** Feed one sampled level and read the speaking flag for that instant. */
  push(level: number, now: number): boolean;
  /** Forget the last loud window (microphone released). */
  reset(): void;
}

/**
 * The speaking pulse is microphone activity, not transcription. ASR text only
 * arrives at a provider boundary, so driving the pulse from a caption made it
 * appear after the candidate had already stopped talking. This gate reads the
 * real level, holds the flag briefly through natural pauses, and never waits
 * for the transcript. Time is a parameter so the decay is deterministic.
 */
export function createMicSpeakingGate(
  options: { threshold?: number; holdMs?: number } = {},
): MicSpeakingGate {
  const threshold = options.threshold ?? MIC_SPEAKING_RMS;
  const holdMs = options.holdMs ?? MIC_SPEAKING_HOLD_MS;
  let lastLoudAt: number | null = null;
  return {
    push(level: number, now: number): boolean {
      if (level >= threshold) lastLoudAt = now;
      return lastLoudAt !== null && now - lastLoudAt <= holdMs;
    },
    reset(): void {
      lastLoudAt = null;
    },
  };
}

type MicAudioContextCtor = typeof AudioContext;

/** Resolve the browser's AudioContext constructor (Safari exposes only webkitAudioContext). */
function resolveMicAudioContextCtor(): MicAudioContextCtor | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: MicAudioContextCtor }).webkitAudioContext
  );
}

/**
 * Create and start the level monitor's AudioContext on the tap itself. Mobile
 * Safari only lets an AudioContext start from a user gesture: created after
 * `await getUserMedia` it stays suspended, every analyser read is silence and
 * the speaking pulse never lights even though capture works. Returns null when
 * the browser cannot start one.
 */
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

/** Idempotent release so every path that drops the stream also drops its context. */
function closeMicAudioContext(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    void ctx.close().catch(() => undefined);
  } catch {
    /* already closed by the browser */
  }
}

/**
 * Poll the live microphone level through an AnalyserNode. No audio is routed to
 * the speakers and no recorder is created: this is measurement only, and the
 * returned stop closes the AudioContext so a muted microphone is not kept hot.
 *
 * The context is created by the caller on the user gesture; the monitor only
 * wires it to the stream once permission has resolved.
 */
function startMicLevelMonitor(
  ctx: AudioContext,
  stream: MediaStream,
  onSpeaking: (speaking: boolean) => void,
): () => void {
  // The context was started on the click; resuming again covers a browser that
  // suspended it while the permission prompt was open.
  void ctx.resume().catch(() => undefined);
  let source: MediaStreamAudioSourceNode;
  let analyser: AnalyserNode;
  try {
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
  } catch {
    closeMicAudioContext(ctx);
    return () => undefined;
  }
  analyser.fftSize = MIC_ANALYSER_FFT_SIZE;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const gate = createMicSpeakingGate();
  let last: boolean | null = null;
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    const speaking = gate.push(computeMicRms(samples), Date.now());
    if (speaking === last) return;
    last = speaking;
    onSpeaking(speaking);
  }, MIC_LEVEL_SAMPLE_MS);
  let stopped = false;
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
    closeMicAudioContext(ctx);
    onSpeaking(false);
  };
}

/**
 * Half-duplex rule for the composed planner: the candidate's microphone audio
 * is forwarded to speech recognition only while the interviewer is silent.
 * The interviewer's TTS leaves the speakers, so forwarding during playback
 * transcribes the interviewer's own sentence as the candidate's answer.
 */
export function micRelayActive(state: {
  relayStopped: boolean;
  stale: boolean;
  speaking: boolean;
}): boolean {
  return !state.relayStopped && !state.stale && !state.speaking;
}

export interface MicMutePlan {
  /** The one answer to commit now, or null when nothing was spoken. */
  submit: string | null;
  /** Muting never parks spoken text in the typed field. */
  typedDraft: null;
  /** Keep the caption visible while the commit is posted (or when it is final). */
  keepCaption: boolean;
}

/**
 * Muting is a submit gesture, not a retraction: in a real interview, closing
 * your mouth does not take back words the interviewer already heard. The text
 * the provider has already transcribed is committed as the current answer, and
 * it is never moved into the typed field. A draft that already became a
 * conversation line is left alone, so muting cannot delete it.
 */
export function planMicMute(state: {
  /** Text the quiet committer already armed for this draft. */
  armedText: string;
  /** The live draft/caption the candidate can see. */
  draftText: string;
  /** True when the draft already became a conversation line. */
  committed: boolean;
}): MicMutePlan {
  if (state.committed) return { submit: null, typedDraft: null, keepCaption: true };
  const text = state.armedText.trim() || state.draftText.trim();
  return text
    ? { submit: text, typedDraft: null, keepCaption: true }
    : { submit: null, typedDraft: null, keepCaption: false };
}

/**
 * Batch-capture rule for the planner. A recorder window is a whole answer
 * fragment, so it cannot be trimmed like a PCM window: a window that ends while
 * the interviewer is speaking is echo and must be discarded rather than
 * transcribed. A stopped window (mute/unmount) is dropped too.
 */
export function shouldSubmitCaptureWindow(state: {
  stopped: boolean;
  hasAudio: boolean;
  speaking: boolean;
}): boolean {
  return (
    shouldSubmitBatchWindow({ stopped: state.stopped, hasAudio: state.hasAudio }) &&
    !state.speaking
  );
}

/**
 * Composed-mode planner adapter. It uses only the caller's custom providers:
 * speech recognition for candidate speech, the interviewer model for turns and
 * speech output for the interviewer's voice. No LiveKit room, token or
 * realtime provider is involved.
 */
export function useComposedPlanner(): VoiceRoomShellProps {
  const router = useRouter();
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [mode, setMode] = useState<ComposedAsrMode | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [candidateCaption, setCandidateCaption] = useState("");
  const [typedDraft, setTypedDraftState] = useState("");
  const [micOn, setMicOn] = useState(false);
  // A mic click that is waiting for permission or the SSE handshake: the shell
  // disables the button and shows a pending state instead of "Mic off".
  const [micStarting, setMicStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  // Synchronous mirror of the speaking indicator. The PCM relay reads it per
  // capture window, so the candidate's microphone audio is never forwarded
  // while the interviewer's voice is playing. Without this, TTS output from the
  // speakers is transcribed as the candidate and the "answer" is the
  // interviewer's own sentence (half-duplex, like a phone call).
  const speakingRef = useRef(false);
  const markSpeaking = useCallback((value: boolean) => {
    speakingRef.current = value;
    setIsAgentSpeaking(value);
  }, []);
  // Real microphone activity, not caption presence: the shell's green pulse is
  // lit while the candidate actually speaks.
  const [isUserSpeaking, setIsUserSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finalConfig, setFinalConfig] = useState<ConfirmableConfig | null>(null);
  // A failed completion keeps its ready result here so the candidate can retry
  // the same idempotent save directly, even at the message cap.
  const [completionRetry, setCompletionRetry] = useState<AgentResult | null>(null);
  // Spoken answers that failed while the candidate was already typing a newer
  // answer are kept by submission identity, so the newer draft is never
  // overwritten and a later failure never replaces an earlier unresolved one.
  const [failedSpoken, setFailedSpoken] = useState<FailedSpokenAnswer[]>([]);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const {
    unlock: unlockAudio,
    playPcmStream,
    stop: stopStreamingAudio,
  } = useStreamingAudio();

  const mountedRef = useRef(false);
  const idRef = useRef<string | null>(null);
  const modeRef = useRef<ComposedAsrMode | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const busyRef = useRef(false);
  const completedRef = useRef(false);
  const startedRef = useRef<Promise<string> | null>(null);
  const openingRef = useRef(false);
  const runOpeningRef = useRef<() => Promise<void>>(async () => {});
  const partialRef = useRef("");
  // Mirrors the on-screen caption so a mid-answer bridge failure can hand the
  // candidate's words back to the typed field instead of clearing them.
  const captionRef = useRef("");
  // Monotonic identity for captured speech. A final transcript starts a new
  // capture, so a later capture can be told apart from an earlier one even when
  // both say the same words. A queued answer remembers the capture it saw.
  const draftCaptureRef = useRef(0);
  // Text captured at the last provider boundary. It stays FIXED for the open
  // turn: every later provider update is cumulative for the NEW segment only,
  // so combining against the ever-growing draft would repeat the new segment.
  const boundaryPrefixRef = useRef<string | null>(null);
  // A final utterance arriving while the LLM is thinking is queued, not lost.
  // Each entry remembers the draft capture it saw when queued so a later start
  // cannot consume speech that arrived while it waited.
  const pendingTurnsRef = useRef<QueuedTurnSnapshot[]>([]);
  // The answer an idle delivery already handed to a start. Batch windows can
  // drain in one tick, so later deliveries must queue behind this head instead
  // of deferring it again.
  const scheduledHeadRef = useRef<QueuedTurnSnapshot | null>(null);
  const teardownRef = useRef<(() => void) | null>(null);
  const playbackTokenRef = useRef(0);
  const audioUrlRef = useRef<string | null>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  const runTurnRef = useRef<
    (
      text: string,
      queuedSnapshot?: QueuedTurnSnapshot | null,
      retryId?: number | null,
    ) => Promise<boolean>
  >(async () => false);
  // Monotonic identity for failed spoken submissions, so each unresolved
  // answer is retained and retried independently of the others.
  const submissionSeqRef = useRef(0);
  const quietRef = useRef<QuietCommitter | null>(null);
  const finalRevisionRef = useRef<FinalRevisionTracker | null>(null);
  const pendingRevisionRef = useRef<number | null>(null);
  // The exact draft the pending revision's decision evaluated, fixed at its
  // provider boundary. A decisive reply commits this snapshot, never words the
  // candidate spoke into the next segment while the decision was in flight.
  const pendingRevisionDraftRef = useRef<string | null>(null);
  // Mirrors `typedDraft` synchronously so an async failure can tell whether
  // restoring its answer would overwrite text the candidate just typed.
  const typedDraftRef = useRef("");
  // Terminal client state for the bfcache restore check; a ref because the
  // pageshow listener is installed once.
  const finalConfigRef = useRef<ConfirmableConfig | null>(null);
  // True only after the ASR provider marks the transcript final. Interim
  // partials may be displayed but never committed as a turn.
  const draftFinalRef = useRef(false);
  useEffect(() => {
    const committer = createQuietCommitter((text, id) => {
      if (id !== idRef.current || completedRef.current || !mountedRef.current) return;
      if (!draftFinalRef.current) return;
      // The quiet timer is a commit path too: consume its observed revision
      // now, so a late decisive reply for the same utterance cannot submit
      // whatever newer interim text arrives after this answer was committed.
      finalRevisionRef.current?.markCurrentSubmitted();
      pendingRevisionRef.current = null;
      pendingRevisionDraftRef.current = null;
      partialRef.current = "";
      boundaryPrefixRef.current = null;
      draftFinalRef.current = false;
      captionRef.current = clearConsumedCaption(captionRef.current, text);
      setCandidateCaption("");
      void runTurnRef.current(text);
    });
    quietRef.current = committer;
    finalRevisionRef.current = createFinalRevisionTracker();
    return () => {
      committer.cancel();
      quietRef.current = null;
      finalRevisionRef.current = null;
    };
  }, []);
  // Synchronous startup gate: a second click cannot open another capture while
  // bridge readiness or microphone permission is still pending. The epoch is
  // bumped on stop/unmount to invalidate an in-flight startup.
  const micStartingRef = useRef(false);
  const micStartupEpochRef = useRef(0);
  // Resolves/cancels the SSE "ready" wait. Clearing only its timer would leave
  // startMic awaiting a promise that can never settle; this also lets stopMic
  // and unmount abandon the handshake immediately.
  const micHandshakeCancelRef = useRef<(() => void) | null>(null);
  // Stops the mic-level analyser. Called on mute, handshake failure and unmount
  // so the AudioContext never outlives the capture it measures.
  const micLevelStopRef = useRef<(() => void) | null>(null);
  // The context created on the tap, owned here until the monitor takes it over.
  // Without this, stopping the mic while the permission prompt is still pending
  // leaves the context open until the prompt settles (which may be never).
  const micLevelCtxRef = useRef<AudioContext | null>(null);

  /** Single typed-draft setter that keeps the synchronous retry check fresh. */
  const setTypedDraft = useCallback((value: string) => {
    typedDraftRef.current = value;
    setTypedDraftState(value);
  }, []);

  const stopMicLevel = useCallback(() => {
    micLevelStopRef.current?.();
    micLevelStopRef.current = null;
    // A context still owned here never reached the monitor (the permission
    // prompt was abandoned), so nothing else will close it.
    const pendingCtx = micLevelCtxRef.current;
    micLevelCtxRef.current = null;
    if (pendingCtx) closeMicAudioContext(pendingCtx);
  }, []);

  /** Stop and release unary audio before another reply owns the speaker. */
  const stopUnaryPlayback = useCallback(() => {
    releaseUnaryPlayback(audioElementRef.current, audioUrlRef.current, (url) =>
      URL.revokeObjectURL(url),
    );
    audioElementRef.current = null;
    audioUrlRef.current = null;
  }, []);

  const stopMic = useCallback((mode: "discard" | "preserve" = "discard") => {
    const preservePending = mode === "preserve";
    // Muting is not a submit gesture. If the automatic finalization has not
    // completed yet, keep the pending words in an empty typed field instead of
    // deleting them; the candidate can edit and send explicitly.
    if (preservePending) {
      const pending = (quietRef.current?.armedText() || partialRef.current || captionRef.current).trim();
      if (pending && typedDraftRef.current === "") setTypedDraft(pending);
    }
    // Invalidate any startup between the first click and getUserMedia: when the
    // permission promise resolves its tracks must be stopped, not captured.
    micStartupEpochRef.current += 1;
    micStartingRef.current = false;
    micHandshakeCancelRef.current?.();
    micHandshakeCancelRef.current = null;
    setMicStarting(false);
    quietRef.current?.cancel();
    boundaryPrefixRef.current = null;
    finalRevisionRef.current?.reset();
    pendingRevisionRef.current = null;
    pendingRevisionDraftRef.current = null;
    draftFinalRef.current = false;
    teardownRef.current?.();
    teardownRef.current = null;
    stopMicLevel();
    setIsUserSpeaking(false);
    setMicOn(false);
    setCandidateCaption("");
    captionRef.current = "";
    partialRef.current = "";
  }, [setTypedDraft, stopMicLevel]);

  /** TTS is a per-turn enhancement: a failure never blocks the planning flow. */
  const speak = useCallback(async (id: string, text: string) => {
    const token = ++playbackTokenRef.current;
    stopStreamingAudio();
    stopUnaryPlayback();
    // Claim the speaker before the request starts. The reply is already visible
    // and its voice is about to play, so any PCM captured from here on is the
    // interviewer's own output. Claiming before the fetch also closes the gap
    // where echo could reach the provider. Every exit below releases the claim,
    // so a failed or superseded request can never mute capture for good.
    markSpeaking(true);
    // The fetch may resolve after unmount or after a newer turn replaced this
    // one; never start audio or flip the speaking state for a superseded reply.
    const isCurrent = () => mountedRef.current && token === playbackTokenRef.current;
    try {
      const speech = await requestComposedSpeech(id, text, isCurrent);
      if (!speech || !isCurrent()) {
        // This reply still owns the token but has no audio: release the speaker
        // or the relay would stay off for the rest of the interview. A
        // superseded reply leaves the state to the newer token that replaced it.
        if (isCurrent()) markSpeaking(false);
        return;
      }
      if (speech.mode === "stream") {
        // `playPcmStream` rejects a current-generation transport failure; the
        // helper clears the speaking indicator in both the success and failure
        // paths without touching a newer token's state.
        await playComposedStream({
          body: speech.body,
          isCurrent,
          play: playPcmStream,
          setSpeaking: markSpeaking,
        });
        return;
      }

      const blob = await speech.response.blob();
      if (!isCurrent()) return;
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioElementRef.current = audio;
      audio.onended = () => {
        if (audioElementRef.current !== audio) return;
        markSpeaking(false);
        audioElementRef.current = null;
      };
      markSpeaking(true);
      void audio.play().catch(() => {
        // A superseded turn's rejected play() must not clear the indicator
        // that a newer utterance just set (same guard as `onended`).
        if (audioElementRef.current !== audio) return;
        markSpeaking(false);
        audioElementRef.current = null;
      });
    } catch {
      // The planner text remains visible; only the voice is lost.
      if (isCurrent()) markSpeaking(false);
    }
  }, [markSpeaking, playPcmStream, stopStreamingAudio, stopUnaryPlayback]);

  const complete = useCallback(async (id: string, result: AgentResult) => {
    if (completedRef.current || !result.ready || !result.config) return;
    completedRef.current = true;
    busyRef.current = true;
    setBusy(true);
    const response = await completeComposedGeneration(id, result);
    busyRef.current = false;
    setBusy(false);
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Keep the ready result so the candidate can retry the exact same save.
      // No extra planner turn is issued (there may be no message budget left).
      completedRef.current = false;
      setCompletionRetry(result);
      setError(response.message);
      return;
    }
    setCompletionRetry(null);
    stopMic();
    finalConfigRef.current = result.config;
    setFinalConfig(result.config);
  }, [stopMic]);

  /** Resolves true only when the answer is in the conversation (or queued there). */
  const runTurn = useCallback(
    async (
      text: string,
      queuedSnapshot: QueuedTurnSnapshot | null = null,
      retryId: number | null = null,
    ): Promise<boolean> => {
      const id = idRef.current;
      if (!id || completedRef.current || !mountedRef.current) return false;
      // A newer draft capture that arrived while this answer waited in the queue
      // is the candidate's next utterance: keep both it and its grace timer
      // intact. A replacement answer (no newer capture) supersedes the pending
      // grace as before. Calls that came FROM the timer already disarmed it in
      // the committer, so that cancellation is a no-op and cannot submit twice.
      const preserveNewerDraft = beginTurnDraft({
        liveDraft: partialRef.current,
        liveCapture: draftCaptureRef.current,
        queued: queuedSnapshot,
        cancelGrace: () => clearPendingQuietGrace(quietRef.current),
      });
      const snapshot: QueuedTurnSnapshot = {
        text,
        captureAtQueue: partialRef.current.trim() ? draftCaptureRef.current : null,
      };
      if (busyRef.current) {
        pendingTurnsRef.current.push(snapshot);
        return true; // accepted for later delivery, not a failure to retry
      }
      // A setup-save failure can leave an accepted answer queued while the
      // planner is idle again. A newer turn must not jump ahead of it: start the
      // queued answer now and keep the newer one behind it, in order. While that
      // head is already scheduled, later deliveries (e.g. several batch windows
      // draining in one tick) only extend the queue. Retries are an explicit
      // action on an earlier answer and are not deferred.
      if (queuedSnapshot === null && retryId === null) {
        const deferred = deferBehindQueuedTurns(
          pendingTurnsRef.current,
          snapshot,
          scheduledHeadRef.current,
        );
        if (deferred) {
          pendingTurnsRef.current = deferred.remaining;
          const head = deferred.head;
          if (head) {
            scheduledHeadRef.current = head;
            queueMicrotask(() => {
              // The reserved head is starting now; a delivery after this point
              // may defer behind the next queued answer again.
              scheduledHeadRef.current = null;
              void runTurnRef.current(head.text, head);
            });
          }
          return true;
        }
      }
      const next: ChatMessage[] = [...messagesRef.current, { role: "candidate", content: text }];
      messagesRef.current = next;
      setMessages(next);
      if (!preserveNewerDraft) {
        captionRef.current = clearConsumedCaption(captionRef.current, text);
        setCandidateCaption("");
        partialRef.current = "";
        boundaryPrefixRef.current = null;
      }
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const response = await postComposedTurn(id, next);
      busyRef.current = false;
      setBusy(false);
      if (!mountedRef.current) return false;
      if (!response.ok) {
        // Roll back the submit so the candidate can retry the same answer. A
        // spoken answer that failed after the caption was cleared is restored
        // into the typed field so it is never lost to a transient provider error.
        messagesRef.current = messagesRef.current.slice(0, -1);
        setMessages(messagesRef.current);
        setError(
          response.code === "provider_failed" || response.code === "provider_invalid_output"
            ? "The interviewer could not respond. Your answer was kept — try again or edit it."
            : response.message,
        );
        // Restore into an empty field, but never overwrite a newer typed draft:
        // retain the failed answer for its own retry control instead.
        const kept = keepFailedAnswer({ failedText: text, typedDraft: typedDraftRef.current });
        setTypedDraft(kept.typedDraft);
        // Each failure keeps its own identity: a retry updates (or clears) only
        // its matching entry, and a new failure never discards older retries.
        const failedId = retryId ?? ++submissionSeqRef.current;
        setFailedSpoken((current) =>
          kept.retryText === null
            ? // The answer is back in the typed field, so it needs no separate
              // retry entry (a failed retry moves there without duplicating it).
              removeFailedSpokenAnswer(current, retryId)
            : addFailedSpokenAnswer(current, { id: failedId, text: kept.retryText }),
        );
        const queued = pendingTurnsRef.current.shift();
        if (queued) queueMicrotask(() => void runTurnRef.current(queued.text, queued));
        return false;
      }
      // The planner just answered the REVISED conversation: any ready result
      // saved before this turn is now stale. Clear it before handling the reply
      // (a failed turn above rolls the answer back and keeps the retry instead).
      // When the message cap is reached without a new ready result, no retry
      // remains — the candidate cannot save a config from an old conversation.
      // Only the failed answer's own successful retry clears its retry control;
      // an unrelated answer (e.g. a queued one) must leave the others retryable.
      setFailedSpoken((failed) => removeFailedSpokenAnswer(failed, retryId));
      setCompletionRetry(null);
      const result = response.data.result;
      const withReply: ChatMessage[] = [
        ...messagesRef.current,
        { role: "agent", content: result.reply },
      ];
      messagesRef.current = withReply;
      setMessages(withReply);
      void speak(id, result.reply);
      if (result.ready && result.config) {
        void complete(id, result);
        return true;
      }
      const queued = pendingTurnsRef.current.shift();
      if (queued) queueMicrotask(() => void runTurnRef.current(queued.text, queued));
      return true;
    },
    [complete, setTypedDraft, speak],
  );

  // Keep the latest turn callback for async/EventSource paths without touching
  // a ref during render.
  useEffect(() => {
    runTurnRef.current = runTurn;
  }, [runTurn]);

  // The composed planner opens like the realtime one: the interviewer speaks
  // first. An empty conversation tells the server to greet and ask the first
  // question, so no synthetic candidate line is recorded or shown.
  const runOpening = useCallback(async (): Promise<void> => {
    const id = idRef.current;
    if (!id || completedRef.current || !mountedRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const response = await postComposedTurn(id, []);
    busyRef.current = false;
    setBusy(false);
    if (!mountedRef.current) return;
    if (!response.ok) {
      setError(response.message);
      return;
    }
    const result = response.data.result;
    const withReply: ChatMessage[] = [
      ...messagesRef.current,
      { role: "agent", content: result.reply },
    ];
    messagesRef.current = withReply;
    setMessages(withReply);
    void speak(id, result.reply);
    if (result.ready && result.config) void complete(id, result);
  }, [complete, speak]);

  useEffect(() => {
    runOpeningRef.current = runOpening;
  }, [runOpening]);

  // Browser back/forward can restore a finished planner from bfcache with its
  // confirmation state intact. Only a finished planner reloads into a new
  // generation; an unfinished one keeps its transcript and typed draft.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      const finished = finalConfigRef.current !== null;
      if (shouldReloadRestoredPlanner({ persisted: event.persisted, finished })) {
        window.location.reload();
        return;
      }
      if (!event.persisted) return;
      // bfcache freezes timers and playback without running cleanup. A speaking
      // flag captured before the freeze would otherwise keep the relay muted
      // after the page is restored, silently ending transcription.
      stopStreamingAudio();
      stopUnaryPlayback();
      markSpeaking(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [markSpeaking, stopStreamingAudio, stopUnaryPlayback]);

  useEffect(() => {
    let active = true;
    mountedRef.current = true;
    async function boot() {
      try {
        // Strict Mode replays setup; one in-flight start is shared by both
        // setups so a remount cannot create two generation records.
        if (!startedRef.current) {
          startedRef.current = startComposedGeneration().then((started) => {
            if (!started.ok) throw new Error(started.message);
            if (!started.data.id) throw new Error("Interview generation could not start.");
            return started.data.id;
          });
        }
        const id = await startedRef.current;
        if (!active) return;
        idRef.current = id;
        setGenerationId(id);

        const configResponse = await fetch(
          `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/config`,
          { cache: "no-store" },
        );
        if (!active) return;
        if (configResponse.ok) {
          const config = (await configResponse.json().catch(() => null)) as { mode?: string } | null;
          if (config?.mode === "stream" || config?.mode === "batch") {
            modeRef.current = config.mode;
            setMode(config.mode);
          }
        } else {
          const body = (await configResponse.json().catch(() => null)) as ApiError | null;
          // Custom mode requires ASR: ask for setup instead of presenting voice
          // as an optional extra. The inline typed answer remains available.
          setError(body?.error?.message ?? ASR_SETUP_REQUIRED);
        }
        if (!active || openingRef.current) return;
        openingRef.current = true;
        await runOpeningRef.current();
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "Interview generation could not start.");
      }
    }
    void boot();
    return () => {
      active = false;
      mountedRef.current = false;
      micStartupEpochRef.current += 1;
      micStartingRef.current = false;
      micHandshakeCancelRef.current?.();
      micHandshakeCancelRef.current = null;
      // Invalidate every in-flight TTS callback; a fetch that resolves after
      // unmount must not start streamed or unary playback.
      playbackTokenRef.current += 1;
      quietRef.current?.cancel();
      teardownRef.current?.();
      teardownRef.current = null;
      stopMicLevel();
      setIsUserSpeaking(false);
      stopStreamingAudio();
      stopUnaryPlayback();
      // A remount (Strict Mode) reuses these refs; never restore them with the
      // interviewer still marked as speaking, or capture would stay muted.
      markSpeaking(false);
    };
  }, [markSpeaking, stopMicLevel, stopStreamingAudio, stopUnaryPlayback]);

  async function startMic() {
    const id = idRef.current;
    const currentMode = modeRef.current;
    if (!id || !currentMode || micOn || busyRef.current || micStartingRef.current) return;
    // Lock before the first await: a second click while readiness/permission is
    // pending must never open a second capture.
    micStartingRef.current = true;
    setMicStarting(true);
    const epoch = micStartupEpochRef.current;
    const isStale = () => epoch !== micStartupEpochRef.current || !mountedRef.current;
    setError(null);
    // Create and start the level monitor's AudioContext on the tap itself,
    // before the first await. Mobile Safari only starts a context from a user
    // gesture: created after `getUserMedia` resolves it stays suspended, so the
    // analyser reads silence and the speaking pulse never lights even though
    // capture works. The monitor is wired to the stream once permission lands.
    const levelCtx = createMicAudioContext();
    // Owned by the ref until the monitor takes over, so stopping the mic during
    // the permission prompt releases it instead of leaking an open context.
    micLevelCtxRef.current = levelCtx;
    try {
      // Ask for the microphone on the tap itself. Mobile Safari treats the
      // user gesture as transient: awaiting the SSE handshake first can make
      // it suppress the permission prompt entirely.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (isStale()) {
        stream.getTracks().forEach((track) => track.stop());
        micLevelCtxRef.current = null;
        closeMicAudioContext(levelCtx);
        return;
      }
      // Measure the real microphone level from the moment capture starts. The
      // pulse follows speech immediately instead of waiting for a transcript.
      const stopLevel = levelCtx
        ? startMicLevelMonitor(levelCtx, stream, setIsUserSpeaking)
        : () => undefined;
      micLevelStopRef.current = stopLevel;
      // The monitor owns the context now; stopMicLevel releases it through
      // `stopLevel`, not through the pending-startup ref.
      micLevelCtxRef.current = null;
      // Preliminary teardown releases the microphone even if the bridge
      // handshake fails before the full teardown is installed.
      teardownRef.current = () => {
        stopLevel();
        stream.getTracks().forEach((track) => track.stop());
      };

      if (currentMode === "stream") {
        const es = new EventSource(
          `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream`,
        );
        // The EventSource-only teardown must still release the microphone: until
        // the full teardown is installed below, a readiness failure or a mic-off
        // during the handshake would otherwise strand an open capture.
        teardownRef.current = () => {
          es.onmessage = null;
          es.onerror = null;
          es.close();
          stopLevel();
          stream.getTracks().forEach((track) => track.stop());
        };
        let streamId: string | null = null;
        let relayStop: (() => void) | null = null;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const ready = await new Promise<boolean>((resolve) => {
          // Abandoning the handshake must settle the promise: clearing only the
          // timeout would leave startMic awaiting forever and the mic button
          // stuck in its starting state.
          let cancelHandshake: () => void = () => {};
          const clearHandshake = () => {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            if (micHandshakeCancelRef.current === cancelHandshake) {
              micHandshakeCancelRef.current = null;
            }
          };
          const fail = (message: string) => {
            if (settled) return;
            settled = true;
            clearHandshake();
            // A timer from a superseded startup (mic-off/unmount or a newer
            // start) must not cancel the live committer or show a false error.
            if (isStale()) {
              resolve(false);
              return;
            }
            quietRef.current?.cancel();
            boundaryPrefixRef.current = null;
            finalRevisionRef.current?.reset();
            // Close the bridge AND release the microphone through the single
            // teardown path, then forget it: nothing owns those tracks anymore.
            teardownRef.current?.();
            teardownRef.current = null;
            setError(message);
            resolve(false);
          };
          cancelHandshake = () => {
            if (settled) return;
            settled = true;
            clearHandshake();
            resolve(false);
          };
          micHandshakeCancelRef.current = cancelHandshake;
          timer = setTimeout(() => fail("Live transcription did not start. Try again."), 12000);
          // A draft after a non-decisive boundary may carry only the newest
          // segment, so append it to the fixed boundary prefix instead of
          // losing it.
          const applyDraft = (text: string, finalized: boolean, revision?: number) => {
            // The prefix is fixed at the boundary and survives an interim
            // cancel; using the ever-growing armed text would lose or repeat
            // the finalized segment.
            const nextText = nextDraftText(text, boundaryPrefixRef.current);

            // A server "keep the turn open" partial arrives AFTER the
            // provider's final transcript. It must refresh the grace, not
            // invalidate the final draft.
            const serverOpenTurn =
              revision !== undefined &&
              pendingRevisionRef.current !== null &&
              revision === pendingRevisionRef.current &&
              draftFinalRef.current;

            // That partial can also be overtaken by the next segment's
            // transcript while its revision still matches; never let the older
            // segment shrink the draft the newer transcript already built.
            const draftText = serverOpenTurn
              ? mergeOpenTurnPartial(partialRef.current, nextText)
              : nextText;
            partialRef.current = draftText;
            captionRef.current = draftText;
            setCandidateCaption(draftText);

            if (finalized) {
              draftFinalRef.current = true;
              // A final transcript is a new capture, even when it repeats words
              // from an earlier one. Queued answers compare this identity, not
              // text, so a repeated "Yes" is never mistaken for the old draft.
              draftCaptureRef.current += 1;
              // The ASR provider has produced a final transcript. Commit it
              // after a short grace; a later decisive server event commits
              // immediately and supersedes this timer.
              quietRef.current?.arm(draftText, idRef.current ?? "");
              return;
            }

            if (serverOpenTurn) {
              if (quietRef.current?.isArmed()) quietRef.current.refresh(draftText);
              else quietRef.current?.arm(draftText, idRef.current ?? "");
              return;
            }

            // A genuine interim means the previous final is no longer the
            // whole utterance; wait for the next ASR final.
            draftFinalRef.current = false;
            quietRef.current?.cancel();
          };
          es.onmessage = (event) => {
            const data = JSON.parse(event.data) as {
              type: string;
              streamId?: string;
              text?: string;
              message?: string;
              decisive?: boolean;
              revision?: number;
            };
            if (data.type === "ready" && data.streamId) {
              streamId = data.streamId;
              // A fresh server stream starts its revisions at zero again.
              finalRevisionRef.current?.reset();
              if (!settled) {
                settled = true;
                if (timer !== null) clearTimeout(timer);
                timer = null;
                if (micHandshakeCancelRef.current === cancelHandshake) {
                  micHandshakeCancelRef.current = null;
                }
                resolve(true);
              }
            } else if (data.type === "partial" && data.text) {
              applyDraft(data.text, false, data.revision);
            } else if (data.type === "transcript" && data.text) {
              applyDraft(data.text, true);
            } else if (data.type === "final") {
              const revision = data.revision ?? -1;
              if (data.decisive === true) {
                // Commit only for the utterance this decision evaluated, and
                // never twice for the same revision (stale/duplicate replies).
                // A quiet-timer commit also marks its revision submitted, so a
                // late decisive reply cannot submit newer interim text.
                const tracker = finalRevisionRef.current;
                if (
                  !tracker ||
                  !canCommitDecisiveDraft(tracker, revision, draftFinalRef.current)
                ) {
                  return;
                }
                // Submit only the draft this revision's decision evaluated. A
                // transcript for the candidate's next segment may have landed
                // while the decision was pending; it must not become this
                // answer (the provider does not order it against server events).
                const { commit, leftover } = splitDecisiveDraft(
                  partialRef.current,
                  pendingRevisionDraftRef.current,
                );
                tracker.markSubmitted(revision);
                pendingRevisionRef.current = null;
                pendingRevisionDraftRef.current = null;
                boundaryPrefixRef.current = null;
                submitSpoken(commit);
                // Keep the newer words for their own revision instead of
                // dropping them with the committed snapshot.
                if (leftover) {
                  partialRef.current = leftover;
                  draftCaptureRef.current += 1;
                  draftFinalRef.current = true;
                  captionRef.current = leftover;
                  setCandidateCaption(leftover);
                  quietRef.current?.arm(leftover, idRef.current ?? "");
                }
              } else {
                // Provider boundary only. Record the revision and the exact
                // draft it evaluated; a later decisive reply must commit that
                // snapshot, not text from the candidate's next segment.
                finalRevisionRef.current?.observe(revision);
                pendingRevisionRef.current = revision;
                const spoken = partialRef.current.trim();
                pendingRevisionDraftRef.current = spoken;
                if (spoken) {
                  // Fix the prefix here, once. Later provider updates carry only
                  // the new cumulative segment and must not extend the prefix.
                  boundaryPrefixRef.current = spoken;
                  if (draftFinalRef.current) {
                    quietRef.current?.arm(spoken, idRef.current ?? "");
                  }
                }
              }
            } else if (data.type === "error") {
              quietRef.current?.cancel();
              boundaryPrefixRef.current = null;
              finalRevisionRef.current?.reset();
              if (!settled) fail(data.message ?? "Live transcription failed.");
              else setError(data.message ?? "Live transcription failed.");
            }
          };
          es.onerror = () => fail("Live transcription connection failed. Check your connection.");
        });
        if (!ready || isStale()) {
          teardownRef.current?.();
          teardownRef.current = null;
          return;
        }
        // Serial and bounded: a window is posted only after the previous one
        // settles, and a stalled provider fails the relay instead of leaving an
        // ever-growing queue between speech and its transcript. The planner
        // previously chained POSTs without a deadline or overflow limit, so one
        // slow upload pushed every later caption further behind real time.
        const uploader = createBoundedPcmUploader({
          upload: (base64, signal) => {
            const activeId = streamId;
            if (!activeId) return Promise.resolve();
            return fetch(
              `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream?streamId=${encodeURIComponent(activeId)}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ streamId: activeId, audioBase64: base64 }),
                signal,
              },
            ).then(assertPcmUploadOk);
          },
          onFailure: (reason) => {
            if (isStale()) return;
            // Never keep the microphone hot while its audio is not being
            // transcribed, and never silently switch to another provider.
            setError(
              reason === "overflow"
                ? "Live transcription fell behind, so the microphone was turned off. Turn it on again to continue."
                : reason === "timeout"
                  ? "Live audio upload took too long, so the microphone was turned off. Turn it on again to continue."
                  : "Live audio could not be sent, so the microphone was turned off. Turn it on again to continue.",
            );
            stopMic("preserve");
          },
          // Upload round-trip can be longer than a 256 ms capture window on a
          // slow link (measured ~345 ms); merge windows that queue behind the
          // in-flight request so the relay keeps up instead of drifting into
          // the overflow bound and muting the candidate mid-sentence.
          merge: mergePcmBase64,
        });
        let relayStopped = false;
        relayStop = startPcmRelay(
          stream,
          (base64) => {
            if (relayStopped) return;
            uploader.push(base64);
          },
          { isActive: () => micRelayActive({ relayStopped, stale: isStale(), speaking: speakingRef.current }) },
        );
        teardownRef.current = () => {
          relayStopped = true;
          es.onmessage = null;
          es.onerror = null;
          es.close();
          relayStop?.();
          const activeId = streamId;
          void uploader.stop().then(() => {
            if (activeId) {
              void fetch(
                `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream?streamId=${encodeURIComponent(activeId)}`,
                { method: "DELETE" },
              ).catch(() => undefined);
            }
          });
          stopLevel();
          stream.getTracks().forEach((track) => track.stop());
        };
        setMicOn(true);
        return;
      }

      // Batch ASR: every finished window becomes one final candidate turn.
      const recorder = new MediaRecorder(stream);
      let pending: Blob[] = [];
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      // Transcription is not awaited in `onstop`, so two windows can finish
      // out of recording order. Buffer by sequence and deliver in capture
      // order without ever blocking the recorder.
      const windows = createOrderedWindowDeliverer<string>((text) => {
        if (text) void runTurnRef.current(text);
      });
      const submitWindow = async () => {
        if (pending.length === 0) return;
        const sequence = windows.issue();
        const blob = new Blob(pending, { type: recorder.mimeType || "audio/webm" });
        pending = [];
        let text = "";
        try {
          const mimeType = recorderWindowMime(recorder.mimeType, blob.type);
          const response = await postJson<{ text: string }>(
            `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/batch`,
            { audioBase64: toBase64(await blob.arrayBuffer()), mimeType },
          );
          if (!response.ok) {
            setError(response.message);
            return;
          }
          text = response.data.text ?? "";
        } catch {
          setError("The speech provider could not transcribe that recording.");
        } finally {
          // A failed window is an empty slot: later windows still flow.
          windows.settle(sequence, text);
        }
      };
      const schedule = () => {
        // Batch providers expose no streaming turn boundary; each complete
        // window is the ASR unit. Streaming providers use their own final.
        timer = setTimeout(() => {
          timer = null;
          if (recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              /* already stopped by teardown */
            }
          }
        }, 4000);
      };
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) pending.push(event.data);
      };
      recorder.onstop = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (
          shouldSubmitCaptureWindow({
            stopped,
            hasAudio: pending.length > 0,
            speaking: speakingRef.current,
          })
        ) {
          void submitWindow();
        } else {
          // Mic-off/unmount or interviewer playback: discard this window's
          // audio instead of submitting a shortened planner answer or echo.
          pending = [];
        }
        if (stopped) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        try {
          recorder.start();
          schedule();
        } catch {
          setError("Microphone capture stopped unexpectedly.");
        }
      };
      teardownRef.current = () => {
        stopped = true;
        stopLevel();
        if (timer) clearTimeout(timer);
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            /* already stopped */
          }
        } else {
          stream.getTracks().forEach((track) => track.stop());
        }
      };
      recorder.start();
      schedule();
      setMicOn(true);
    } catch {
      if (isStale()) {
        micLevelCtxRef.current = null;
        closeMicAudioContext(levelCtx);
        return;
      }
      teardownRef.current?.();
      teardownRef.current = null;
      // No teardown may have been installed yet, so close the context here too.
      micLevelCtxRef.current = null;
      closeMicAudioContext(levelCtx);
      setError("Microphone access was denied. Type your answer below instead.");
    } finally {
      if (epoch === micStartupEpochRef.current) {
        micStartingRef.current = false;
        setMicStarting(false);
      }
    }
  }

  /**
   * The decisive-server commit path. The ASR transcript's own quiet timer is
   * the normal path; this handles the server's semantic end-of-turn signal.
   *
   * Duplicate protection uses the stream revision (the utterance identity),
   * which the caller checks before calling here. Answer text is never an
   * identity: the same word ("Yes") can legitimately answer two questions.
   */
  function submitSpoken(raw: string): boolean {
    const id = idRef.current;
    const text = raw.trim();
    if (!id || completedRef.current || !text) return false;
    const pendingRevision = pendingRevisionRef.current;
    if (pendingRevision !== null) {
      // A transcript-final commit can beat the server's decisive reply.
      // Marking this revision submitted prevents the later decisive event
      // from committing the same utterance again.
      finalRevisionRef.current?.markSubmitted(pendingRevision);
      pendingRevisionRef.current = null;
      pendingRevisionDraftRef.current = null;
    }
    partialRef.current = "";
    boundaryPrefixRef.current = null;
    captionRef.current = clearConsumedCaption(captionRef.current, text);
    setCandidateCaption("");
    // Commit while draftFinalRef is still true: the committer's onCommit guard
    // rejects a commit after the final flag is cleared.
    quietRef.current?.commitNow(text, id);
    draftFinalRef.current = false;
    return true;
  }

  function toggleMic() {
    unlockAudio();
    if (micOn) {
      // Muting is a submit gesture for speech the provider has already heard.
      // Parking those words in the typed field (or clearing the caption) would
      // retract an answer the interviewer already heard; instead commit the
      // buffered draft exactly like a quiet-grace commit.
      const mute = planMicMute({
        armedText: quietRef.current?.armedText() ?? "",
        draftText: captionRef.current || partialRef.current,
        committed: false,
      });
      if (mute.submit) {
        // Treat the buffer as final so the committer's onCommit guard accepts
        // it. submitSpoken also marks an in-flight semantic revision submitted,
        // so its later decisive event cannot post the same answer twice.
        draftFinalRef.current = true;
        submitSpoken(mute.submit);
      }
      stopMic();
      return;
    }
    void startMic();
  }

  /** A typed answer takes the same idempotent completion path as a spoken one. */
  function submitTyped() {
    const text = typedDraft.trim();
    if (!text || busy || !generationId || finalConfig) return;
    unlockAudio();
    setTypedDraft("");
    // The clear is display-only: a failed turn rolls its answer back, so keep
    // that text unless the candidate typed something newer in the meantime.
    void runTurn(text).then((accepted) => {
      if (accepted || !mountedRef.current) return;
      if (typedDraftRef.current === "") setTypedDraft(text);
    });
  }

  /** Retry a spoken answer that failed while the typed field held a new draft. */
  function retryFailedSpoken() {
    // The most recent unresolved answer is the one the candidate just saw fail.
    const answer = latestFailedSpokenAnswer(failedSpoken);
    if (!answer || busyRef.current || finalConfig) return;
    unlockAudio();
    // Keep the entry until the retry itself succeeds; an unrelated success must
    // not silently discard it or any other unresolved answer.
    void runTurn(answer.text, null, answer.id);
  }

  function leave() {
    stopMic();
    router.push("/dashboard");
  }

  /**
   * A confirmed/finished generation is client state. Returning via browser
   * back/forward can restore that state from bfcache and leave the planner
   * showing the previous confirmation forever; reloading starts a fresh
   * server-created generation.
   */
  function startOver() {
    stopMic();
    window.location.reload();
  }

  async function confirm(config: ConfirmableConfig) {
    const id = idRef.current;
    if (!id) return;
    const response = await postJson<{ invitationPath: string; sessionId: string }>(
      `/api/v1/interviews/generation/${encodeURIComponent(id)}/confirm`,
      config,
    );
    if (!response.ok) throw new Error(response.message);
    router.push(`/dashboard/interview/${response.data.sessionId}/ready`);
  }

  // Rolling two-line transcript: the live interim draft is active while the
  // candidate speaks; once the planner replies its line becomes the last one.
  // The overlay renders the full conversation, including that live draft.
  const conversationLines = plannerConversationLines(messages, candidateCaption, busy);
  const transcriptLines = plannerTranscriptLines(messages, candidateCaption, busy);

  return {
    title: "Interview generation",
    subtitle: finalConfig
      ? "Your interview is ready to review."
      : mode === "stream"
        ? "Your AI interviewer is speaking."
        : mode === "batch"
          ? "Listening through your microphone."
          : "Connecting your AI interviewer…",
    headerActions: (
      <button
        type="button"
        onClick={leave}
        className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white"
      >
        <PhoneOff className="h-4 w-4" aria-hidden /> Leave
      </button>
    ),
    isAgentSpeaking,
    isUserSpeaking,
    muted: !micOn,
    transcriptLines,
    onToggleMute: toggleMic,
    agentState: isAgentSpeaking ? "Speaking" : busy ? "Thinking" : "Listening",
    micActive: micOn,
    micStarting,
    micDisabled: !micOn && (mode === null || busy || !generationId),
    typed: {
      value: typedDraft,
      onChange: setTypedDraft,
      onSubmit: submitTyped,
      maxLength: 5000,
      ariaLabel: "Type your answer to the AI interviewer",
      submitDisabled: !typedDraft.trim() || busy || !generationId || Boolean(finalConfig),
    },
    confirmation: finalConfig ? (
      <GenerationConfirmation
        config={finalConfig}
        onConfirm={confirm}
        onStartOver={startOver}
      />
    ) : undefined,
    overlay: {
      open: transcriptOpen,
      onToggle: () => setTranscriptOpen((open) => !open),
      headingId: "live-transcript-heading",
      emptyMessage: "The conversation will appear here as it happens.",
      children:
        conversationLines.length === 0 ? undefined : (
          <div className="flex flex-col gap-2">
            {conversationLines.map((line, index) => (
              <div
                key={`${line.speaker}-${index}`}
                className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${
                  line.speaker === "You"
                    ? "self-end bg-emerald-400/15 text-ink"
                    : "self-start bg-raised text-ink-soft"
                }`}
              >
                <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                  {line.speaker}
                </span>
                {line.text}
              </div>
            ))}
          </div>
        ),
    },
    error,
    extraAfterError:
      (completionRetry && !finalConfig) ||
      (failedSpoken.length > 0 && !finalConfig) ? (
        <div className="flex flex-wrap gap-2">
          {completionRetry && !finalConfig ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const id = idRef.current;
                if (!id || !completionRetry) return;
                // Retry the same idempotent save with the same generation and
                // config, without spending another planner turn.
                void complete(id, completionRetry);
              }}
              className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-ink-soft hover:bg-surface disabled:cursor-not-allowed disabled:opacity-60"
            >
              Retry finishing setup
            </button>
          ) : null}
          {failedSpoken.length > 0 && !finalConfig ? (
            <button
              type="button"
              disabled={busy}
              onClick={retryFailedSpoken}
              className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-ink-soft hover:bg-surface disabled:cursor-not-allowed disabled:opacity-60"
            >
              Retry your answer
            </button>
          ) : null}
        </div>
      ) : undefined,
  };
}
