"use client";

/**
 * The single conversation-room hook. It is surface-agnostic: the planner page
 * and the mock interview room provide a script and an adapter, and every
 * provider, model or wire detail stays inside the adapter.
 *
 * Behaviour owned here:
 * - starting the call once per mount (and surviving StrictMode replays),
 * - muting as a submit gesture (flush before capture stops),
 * - half-duplex microphone level, including the synchronous speaking ref,
 * - ordered voice/typed commits with a typed answer superseding buffered voice,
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
  TurnSource,
} from "@/lib/interview/conversation/contract";
import {
  MIC_LEVEL_SAMPLE_MS,
  computeMicRms,
  createMicSpeakingGate,
  micRelayActive,
  planMicToggle,
} from "./mic-level";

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
}

export const EMPTY_COMMIT_ORDER: CommitOrderState = {
  submittedItemIds: [],
  pendingVoice: null,
  supersededVoice: null,
};

export type CommitOrderEvent =
  | { type: "voiceFinal"; text: string; itemId?: string }
  | { type: "typed"; text: string; buffered?: VoiceAnswer | null }
  | { type: "turnCommitted"; text: string };

export type CommitDropReason = "replayed" | "superseded";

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
  // A partial buffered caption is a prefix of the final transcript. Without an
  // item id, a prefix is the only safe identity for the same utterance.
  return left === right || left.startsWith(right) || right.startsWith(left);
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
    if (state.supersededVoice && sameBufferedVoice(state.supersededVoice, { text, itemId: event.itemId })) {
      return {
        state: { ...state, supersededVoice: null },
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
    return {
      state: {
        ...state,
        supersededVoice: superseded ?? state.supersededVoice,
      },
      submit: { text, source: "typed" },
      superseded,
      dropped: null,
    };
  }

  const text = event.text.trim();
  const supersededVoice =
    state.supersededVoice?.text === text ? null : state.supersededVoice;
  // The adapter emits turnCommitted in order, so any older pending voice is no
  // longer awaiting this event once a turn commits.
  return {
    state: { ...state, pendingVoice: null, supersededVoice },
    submit: null,
    superseded: null,
    dropped: null,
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

type RetryAction =
  | { type: "start" }
  | { type: "commit"; text: string; source: TurnSource }
  | { type: "flush" }
  | { type: "setMic"; on: boolean }
  | { type: "complete" }
  | { type: "finish" };

interface RoomState {
  adapterStatus: ConversationStatus;
  completion: CompletionPhase;
  adapterDone: boolean;
  error: string | null;
  retryable: boolean;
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
  const levelStopRef = useRef<(() => void) | null>(null);
  const levelCtxRef = useRef<AudioContext | null>(null);
  const pendingDisposesRef = useRef<
    Array<{ adapter: ConversationAdapter; token: object }>
  >([]);
  const startStateRef = useRef<{
    adapter: ConversationAdapter;
    promise: Promise<void>;
  } | null>(null);
  const activeAdapterRef = useRef<ConversationAdapter | null>(null);
  const commitQueueRef = useRef<Promise<void>>(Promise.resolve());
  const commitOrderRef = useRef<CommitOrderState>(EMPTY_COMMIT_ORDER);
  const captionItemIdRef = useRef<string | null>(null);
  const lastActionRef = useRef<RetryAction | null>(null);
  const failedActionRef = useRef<RetryAction | null>(null);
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
      const current = viewRef.current.lines;
      let next: ConversationLine[];
      if (line.itemId) {
        const index = current.findIndex((entry) => entry.itemId === line.itemId);
        if (index >= 0) {
          next = current.slice();
          next[index] = line;
        } else {
          next = [...current, line];
        }
      } else {
        next = [...current, line];
      }
      update({ lines: next });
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

  const beginCompletion = useCallback(async (force = false) => {
    // Completion ends the call. Release the level tap before saving or closing
    // so a pending getUserMedia cannot re-arm it after finish.
    stopMicLevel();
    micEpochRef.current += 1;
    micOnRef.current = false;
    micBusyRef.current = false;
    update({ micOn: false, micBusy: false, micLevel: 0, isUserSpeaking: false });

    if (closedRef.current) {
      update({ completion: "complete" });
      return;
    }
    if (completionRunningRef.current) return;
    // A failed save waits for the caller's explicit retry; a late adapter
    // done event must not silently run script.complete() a second time.
    if (completionFailedRef.current && !force) return;
    completionRunningRef.current = true;
    update({ completion: "running" });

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
    if (!mountedRef.current) return;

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
    update({ completion: "complete" });
  }, [adapter, script, stopMicLevel, update]);

  const enqueueCommit = useCallback(
    (text: string, source: TurnSource): Promise<void> => {
      const run = commitQueueRef.current.then(async () => {
        if (!mountedRef.current) return;
        const action: RetryAction = { type: "commit", text, source };
        lastActionRef.current = action;
        try {
          await adapter.commitTurn(text, source);
        } catch (cause) {
          if (!mountedRef.current) return;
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
          if (source === "typed") {
            if (typedDraftRef.current === "") setTypedDraft(text);
          } else if (!viewRef.current.candidateCaption.trim()) {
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
      switch (event.type) {
        case "status": {
          update({ adapterStatus: event.status });
          if (event.status === "done") {
            update({ adapterDone: true });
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
          captionItemIdRef.current = event.itemId ?? null;
          update({ candidateCaption: event.text });
          if (!event.final) break;
          const text = event.text.trim();
          if (!text) {
            update({ candidateCaption: "" });
            break;
          }
          const decision = nextCommitAction(commitOrderRef.current, {
            type: "voiceFinal",
            text,
            itemId: event.itemId,
          });
          commitOrderRef.current = decision.state;
          if (decision.submit) {
            void enqueueCommit(decision.submit.text, decision.submit.source);
          } else if (decision.dropped) {
            captionItemIdRef.current = null;
            update({ candidateCaption: "" });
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
          const text = event.text.trim();
          if (text) {
            appendLine({ speaker: "candidate", text, final: true });
          }
          const decision = nextCommitAction(commitOrderRef.current, {
            type: "turnCommitted",
            text,
          });
          commitOrderRef.current = decision.state;
          if (viewRef.current.candidateCaption.trim() === text) {
            captionItemIdRef.current = null;
            update({ candidateCaption: "" });
          }
          break;
        }
        case "readyToFinish": {
          void beginCompletion();
          break;
        }
        case "done": {
          update({ adapterDone: true });
          void beginCompletion();
          break;
        }
        case "error": {
          // An adapter error is never swallowed. If the adapter says it is
          // retryable, the retry control replays the last action we started.
          const action = event.error.retryable ? lastActionRef.current : null;
          failedActionRef.current = action;
          update({
            retryable: action !== null,
            error: event.error.message.trim() || "The conversation failed.",
          });
          break;
        }
      }
    },
    [appendLine, beginCompletion, enqueueCommit, update],
  );

  const ensureStarted = useCallback((): Promise<void> => {
    const existing = startStateRef.current;
    if (existing && existing.adapter === adapter) return existing.promise;

    const action: RetryAction = { type: "start" };
    lastActionRef.current = action;
    const state: { adapter: ConversationAdapter; promise: Promise<void> } = {
      adapter,
      promise: Promise.resolve(),
    };
    state.promise = (async () => {
      try {
        await adapter.start({
          candidateName,
          greeting: script.greeting(candidateName),
          asksReady: script.asksReady,
        });
      } catch (cause) {
        if (!mountedRef.current) return;
        if (startStateRef.current === state) startStateRef.current = null;
        failedActionRef.current = action;
        update({
          retryable: true,
          error: messageFrom(cause, "The conversation could not start."),
        });
      }
    })();
    startStateRef.current = state;
    return state.promise;
  }, [adapter, candidateName, script, update]);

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

    try {
      await adapter.setMic(true);
      if (epoch !== micEpochRef.current || !mountedRef.current) {
        void adapter.setMic(false).catch(() => undefined);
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
    const plan = planMicToggle({
      micOn: true,
      bufferedCaption: viewRef.current.candidateCaption,
    });
    const epoch = micEpochRef.current + 1;
    micEpochRef.current = epoch;
    micBusyRef.current = true;
    update({ micBusy: true });

    let failure: { action: RetryAction; cause: unknown } | null = null;

    // Muting is a submit gesture: flush the words the provider already heard
    // before capture stops. An empty caption is a no-op, not an error.
    if (plan.kind === "stop" && plan.flush) {
      const action: RetryAction = { type: "flush" };
      lastActionRef.current = action;
      try {
        await adapter.flushSpoken();
      } catch (cause) {
        failure = { action, cause };
      }
    }

    const stopAction: RetryAction = { type: "setMic", on: false };
    lastActionRef.current = stopAction;
    try {
      await adapter.setMic(false);
    } catch (cause) {
      if (!failure) failure = { action: stopAction, cause };
    }

    if (epoch !== micEpochRef.current || !mountedRef.current) return;

    stopMicLevel();
    micOnRef.current = false;
    micBusyRef.current = false;

    if (failure) {
      failedActionRef.current = failure.action;
      update({
        micOn: false,
        micBusy: false,
        isUserSpeaking: false,
        micLevel: 0,
        retryable: true,
        error: messageFrom(
          failure.cause,
          failure.action.type === "flush"
            ? "Your answer could not be sent."
            : "The microphone could not be stopped.",
        ),
      });
      return;
    }
    update({ micOn: false, micBusy: false, isUserSpeaking: false, micLevel: 0 });
  }, [adapter, stopMicLevel, update]);

  const onToggleMute = useCallback(() => {
    if (
      micBusyRef.current ||
      closedRef.current ||
      persistedRef.current ||
      completionRunningRef.current ||
      completionFailedRef.current
    ) {
      return;
    }
    if (micOnRef.current) {
      void stopMic();
    } else {
      void startMic();
    }
  }, [startMic, stopMic]);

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
        // The typed answer owns this turn: the buffered voice must not post
        // after it. Its caption is cleared so muting cannot flush it later.
        captionItemIdRef.current = null;
        update({ candidateCaption: "" });
      }
      setTypedDraft("");
      void enqueueCommit(trimmed, "typed");
    },
    [enqueueCommit, setTypedDraft, update],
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
        void ensureStarted();
        break;
      case "commit":
        void enqueueCommit(action.text, action.source);
        break;
      case "flush":
        void flushOnly();
        break;
      case "setMic":
        if (action.on) void startMic();
        else void stopMic();
        break;
      case "complete":
      case "finish":
        void beginCompletion(true);
        break;
    }
  }, [
    beginCompletion,
    enqueueCommit,
    ensureStarted,
    flushOnly,
    startMic,
    stopMic,
    update,
  ]);

  useEffect(() => {
    if (activeAdapterRef.current !== adapter) {
      activeAdapterRef.current = adapter;
      viewRef.current = INITIAL_STATE;
      setView(INITIAL_STATE);
      commitOrderRef.current = EMPTY_COMMIT_ORDER;
      captionItemIdRef.current = null;
      speakingRef.current = false;
      micOnRef.current = false;
      micBusyRef.current = false;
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

    const unsubscribe = adapter.subscribe(handleEvent);
    void ensureStarted();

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

      const token = {};
      pendingDisposesRef.current.push({ adapter, token });
      queueMicrotask(() => {
        const list = pendingDisposesRef.current;
        const index = list.findIndex((entry) => entry.token === token);
        if (index < 0) return; // a StrictMode re-setup cancelled this disposal
        list.splice(index, 1);
        if (startStateRef.current?.adapter === adapter) {
          startStateRef.current = null;
        }
        void adapter.dispose().catch(() => undefined);
      });
    };
  }, [adapter, ensureStarted, handleEvent, stopMicLevel]);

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
    finish,
  };
}
