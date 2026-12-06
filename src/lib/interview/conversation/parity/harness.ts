/**
 * Provider parity harness.
 *
 * This module makes "same behaviour, different providers" executable without a
 * network, a room, a socket or a React render. It contains:
 *
 * - `createScriptedAdapter`: a deterministic in-memory `ConversationAdapter`
 *   that replays a provider timeline, records every contract call and can be
 *   told to reject a specific step.
 * - `runConversation`: drives the pure reducer (`state.ts`) and the projection
 *   (`projection.ts`) through a timeline and returns one normalised snapshot.
 * - `assertSameBehaviour`: compares two snapshots and names the only permitted
 *   differences as data, so a difference can never be waived silently.
 *
 * The timeline is provider-neutral on purpose. A composed ASR+LLM+TTS adapter
 * and a realtime speech-to-speech adapter are expected to emit the same events
 * for the same conversation; the snapshot is what both must produce.
 */

import type {
  ConversationAdapter,
  ConversationErrorInfo,
  ConversationEvent,
  ConversationKind,
  ConversationScript,
  ConversationStart,
  ConversationStatus,
  DiscardResult,
  TurnSource,
} from "../contract";
import {
  initialConversationState,
  micAllowed,
  reduceConversation,
  statusAfterMic,
  type ConversationState,
} from "../state";
import { overlayModel } from "../projection";
import {
  createComposedAdapter,
  type ComposedCaptureHandlers,
  type ComposedCaptureSession,
  type ComposedOpening,
  type ComposedReply,
  type ComposedTransport,
  type ComposedUtterance,
} from "../adapters/composed";
import {
  createRealtimeAdapter,
  REALTIME_ROOM_EVENT,
  type RealtimeRoom,
  type RealtimeRoomEvent,
  type RealtimeRoomListener,
} from "../adapters/realtime";
import { CAPTION_TOPIC } from "@/lib/utils/constants";

/* -------------------------------------------------------------------------- */
/* Timeline                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * One step of a provider timeline.
 *
 * `event` is something the transport emits. `mic`, `mute` and `typed` are the
 * three driver gestures the hook performs; they exist so a test can prove that
 * muting submits, that an empty mute is a no-op, and that a typed answer keeps
 * its capture order.
 */
export type TimelineStep =
  | { readonly type: "event"; readonly event: ConversationEvent }
  | { readonly type: "mic"; readonly on: boolean }
  | { readonly type: "mute" }
  | { readonly type: "typed"; readonly text: string };

type EventStep = Extract<TimelineStep, { type: "event" }>;

/* -------------------------------------------------------------------------- */
/* Scripted adapter                                                            */
/* -------------------------------------------------------------------------- */

/** A contract call that can be scripted to fail. */
export type AdapterStep =
  | "start"
  | "commitTurn"
  | "flushSpoken"
  | "setMic"
  | "stopCapture"
  | "discardSpoken"
  | "finish";

/** Everything the scripted adapter was asked to do, in call order. */
export type AdapterCall =
  | { readonly step: "start"; readonly input: ConversationStart }
  | {
      readonly step: "commitTurn";
      readonly text: string;
      readonly source: TurnSource;
    }
  | { readonly step: "flushSpoken" }
  | { readonly step: "setMic"; readonly on: boolean }
  | { readonly step: "stopCapture" }
  | { readonly step: "discardSpoken" }
  | { readonly step: "finish"; readonly closing: string }
  | { readonly step: "dispose" };

export interface ScriptedAdapterOptions {
  /** Transport kind; defaults to "interviewer". */
  readonly kind?: ConversationKind;
  /** One step, or a set of steps, that reject instead of succeeding. */
  readonly fail?: AdapterStep | readonly AdapterStep[];
  /**
   * Whether `flushSpoken` submits the buffered candidate words (default true).
   * Set false only to model a transport that cannot flush, never to make a
   * failing test pass.
   */
  readonly flushSubmits?: boolean;
}

/**
 * The scripted adapter plus the harness-only controls. `ConversationAdapter`
 * consumers see only the contract; tests can inspect `calls` and drive the
 * replay with `emit` / `emitNext`.
 */
export interface ScriptedAdapter extends ConversationAdapter {
  readonly calls: readonly AdapterCall[];
  /** Emit the next scripted event; null when the timeline is exhausted. */
  emitNext(): ConversationEvent | null;
  /** Emit one event to every subscriber and keep the flush buffer in sync. */
  emit(event: ConversationEvent): void;
}

function failuresFrom(
  value: AdapterStep | readonly AdapterStep[] | undefined,
): AdapterStep[] {
  if (value === undefined) return [];
  return typeof value === "string" ? [value] : [...value];
}

function failureMessage(step: AdapterStep): string {
  return `scripted ${step} failed`;
}

/**
 * A deterministic adapter that replays `events` and records every call.
 *
 * It honours the contract literally:
 * - `start(input)` records the exact first-turn input it was handed and never
 *   invents a greeting of its own.
 * - `commitTurn` posts once; it does not echo a second answer. A successful
 *   typed submission clears uncommitted voice words (the typed answer
 *   supersedes them); a retraction clears the buffer only for its own item.
 * - `flushSpoken` submits the candidate words already delivered (a partial
 *   buffer included) and clears them; a second flush or an empty buffer emits
 *   nothing. That is what makes "mute submits" testable.
 * - `setMic(false)` only records that capture stopped. Committing is the
 *   caller's decision.
 * - `stopCapture` records the stop-only operation and submits nothing.
 * - `discardSpoken` drops the words buffered for the current answer and keeps
 *   the (scripted) capture open.
 * - `finish(closing)` records the exact closing sentence and, only on success,
 *   emits `done`. A failed finish rejects and never claims completion.
 */
export function createScriptedAdapter(
  events: readonly ConversationEvent[],
  options: ScriptedAdapterOptions = {},
): ScriptedAdapter {
  const failures = new Set<AdapterStep>(failuresFrom(options.fail));
  const listeners = new Set<(event: ConversationEvent) => void>();
  const calls: AdapterCall[] = [];
  const flushSubmits = options.flushSubmits ?? true;

  let cursor = 0;
  let disposed = false;
  let flushCount = 0;
  let buffer: { text: string; itemId?: string } | null = null;

  function emit(event: ConversationEvent): void {
    if (disposed) return;

    // Keep the words the provider has already delivered so a flush can submit
    // them. A partial counts: muting submits what was said so far.
    if (event.type === "caption" && event.speaker === "candidate") {
      const text = event.text.trim();
      if (text.length === 0) {
        if (event.final) buffer = null;
      } else if (event.itemId === undefined) {
        buffer = { text };
      } else {
        buffer = { text, itemId: event.itemId };
      }
    }

    // A turn that already committed is no longer buffered, so a later mute
    // cannot post the same words twice. When both sides carry an identity the
    // id must match too: a replayed earlier commit with the same words must
    // not clear a newer answer that merely repeats them.
    if (event.type === "turnCommitted" && buffer !== null) {
      const sameText = buffer.text === event.text.trim();
      const sameItem =
        event.id === undefined ||
        buffer.itemId === undefined ||
        event.id === buffer.itemId;
      if (sameText && sameItem) buffer = null;
    }

    // A provider retraction removes the buffered words only when it names the
    // buffered item; a retraction of a different item leaves this one intact.
    if (
      event.type === "retract" &&
      event.speaker === "candidate" &&
      buffer !== null &&
      buffer.itemId === event.itemId
    ) {
      buffer = null;
    }

    for (const listener of [...listeners]) listener(event);
  }

  function emitNext(): ConversationEvent | null {
    if (disposed || cursor >= events.length) return null;
    const event = events[cursor]!;
    cursor += 1;
    emit(event);
    return event;
  }

  return {
    kind: options.kind ?? "interviewer",
    calls,

    async start(input: ConversationStart): Promise<void> {
      calls.push({ step: "start", input });
      if (failures.has("start")) throw new Error(failureMessage("start"));
    },

    async commitTurn(text: string, source: TurnSource): Promise<void> {
      calls.push({ step: "commitTurn", text, source });
      if (failures.has("commitTurn")) {
        throw new Error(failureMessage("commitTurn"));
      }
      // A typed answer supersedes voice words that were never committed, so a
      // later mute must not post them too. A failed submission keeps the
      // buffer: the hook may still flush the words the candidate spoke.
      if (source === "typed") buffer = null;
    },

    async flushSpoken(): Promise<void> {
      calls.push({ step: "flushSpoken" });
      if (failures.has("flushSpoken")) {
        throw new Error(failureMessage("flushSpoken"));
      }
      if (!flushSubmits) return;

      const caption = buffer;
      if (caption === null || caption.text.length === 0) return;
      buffer = null;
      flushCount += 1;
      emit({
        type: "turnCommitted",
        text: caption.text,
        source: "voice",
        id: caption.itemId ?? `flush-${flushCount}`,
      });
    },

    async setMic(on: boolean): Promise<void> {
      calls.push({ step: "setMic", on });
      if (failures.has("setMic")) throw new Error(failureMessage("setMic"));
    },

    async stopCapture(): Promise<void> {
      calls.push({ step: "stopCapture" });
      if (failures.has("stopCapture")) {
        throw new Error(failureMessage("stopCapture"));
      }
    },

    async discardSpoken(): Promise<DiscardResult> {
      calls.push({ step: "discardSpoken" });
      if (failures.has("discardSpoken")) {
        throw new Error(failureMessage("discardSpoken"));
      }
      // The current utterance is thrown away; any answer already committed is
      // unaffected, so only the flush buffer is cleared. The scripted adapter
      // never restarts a provider, so capture is listening afterwards.
      buffer = null;
      return { resumed: true };
    },

    async finish(closing: string): Promise<void> {
      calls.push({ step: "finish", closing });
      if (failures.has("finish")) throw new Error(failureMessage("finish"));
      emit({ type: "done" });
    },

    subscribe(listener: (event: ConversationEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async dispose(): Promise<void> {
      calls.push({ step: "dispose" });
      disposed = true;
      listeners.clear();
    },

    emit,
    emitNext,
  };
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                    */
/* -------------------------------------------------------------------------- */

/** A committed answer as the snapshot exposes it. */
export interface CommittedTurnView {
  readonly text: string;
  readonly source: TurnSource;
  readonly id: string | null;
}

/**
 * A run of equal `micAllowed` samples.
 *
 * Boundaries: boundary 0 is before the first timeline step; boundary `k` (k >
 * 0) is after step `k - 1`. So `{ allowed: true, fromStep: 0, toStep: 1 }`
 * means "allowed before the first step". The final run is left open with
 * `toStep: null`.
 */
export interface MicInterval {
  readonly allowed: boolean;
  readonly fromStep: number;
  readonly toStep: number | null;
}

/** Everything two providers must agree on, normalised for comparison. */
export interface ParitySnapshot {
  /** Status transitions, oldest first, with consecutive duplicates removed. */
  readonly statuses: ConversationStatus[];
  /** Projected transcript, one `<label>: <text>` string per visible line. */
  readonly transcript: string[];
  /** True if any candidate line was recorded before the first interviewer line. */
  readonly candidateBeforeOpening: boolean;
  /** Runs of microphone permission, sampled at timeline boundaries. */
  readonly micIntervals: MicInterval[];
  /** Committed answers in order, with a null id when none was supplied. */
  readonly committedTurns: CommittedTurnView[];
  /** Commits that arrived while the interviewer was speaking. */
  readonly halfDuplexViolations: string[];
  /** The exact sentence passed to `finish`, or null when it was never called. */
  readonly closing: string | null;
  /** True only when the final state is `done`. */
  readonly done: boolean;
  /** Every surfaced error message, oldest first. */
  readonly errors: string[];
}

/* -------------------------------------------------------------------------- */
/* Driver                                                                      */
/* -------------------------------------------------------------------------- */

/** A script plus the candidate name needed to build the first-turn input. */
export interface ParityScript extends ConversationScript {
  readonly candidateName: string | null;
}

export interface RunConversationOptions {
  /** Steps that reject, so failure paths can be exercised. */
  readonly fail?: AdapterStep | readonly AdapterStep[];
}

function errorInfo(step: string, cause: unknown): ConversationErrorInfo {
  const message =
    cause instanceof Error && cause.message.trim()
      ? cause.message.trim()
      : `${step} failed`;
  return { code: `parity_${step}`, message, retryable: true };
}

function candidateSpokeFirst(state: ConversationState): boolean {
  let sawInterviewer = false;
  for (const line of state.lines) {
    if (line.speaker === "interviewer") {
      sawInterviewer = true;
    } else if (!sawInterviewer) {
      return true;
    }
  }
  return false;
}

function intervalsFrom(samples: readonly boolean[]): MicInterval[] {
  if (samples.length === 0) return [];
  const intervals: MicInterval[] = [];
  let start = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if (samples[index] !== samples[start]) {
      intervals.push({
        allowed: samples[start]!,
        fromStep: start,
        toStep: index,
      });
      start = index;
    }
  }
  intervals.push({
    allowed: samples[start]!,
    fromStep: start,
    toStep: null,
  });
  return intervals;
}

/* -------------------------------------------------------------------------- */
/* Live providers                                                              */
/* -------------------------------------------------------------------------- */

/** One candidate utterance delivered by a real provider. */
export interface LiveTurn {
  readonly text: string;
  readonly itemId?: string;
  readonly final: boolean;
}

/** One interviewer reply a surface returns after a committed answer. */
export interface LiveReply {
  readonly text: string;
  readonly endCall?: boolean;
}

/**
 * A driver gesture or provider frame for a real adapter.
 *
 * `done` asks the surface to complete the conversation. The composed adapter
 * reaches it through `readyToFinish`/`finish`; the realtime worker sends its
 * terminal packet and the adapter waits for it inside `finish`.
 */
export type LiveStep =
  | { readonly type: "mic"; readonly on: boolean }
  | { readonly type: "mute" }
  | { readonly type: "typed"; readonly text: string }
  | { readonly type: "candidate"; readonly turn: LiveTurn }
  | { readonly type: "done" };

/**
 * One conversation scenario both real adapters can be driven through.
 *
 * `opening` is what the interviewer says first, in speaking order; `replies`
 * is what it says after each committed answer. The steps are the same gestures
 * and provider frames for both surfaces, so a snapshot difference is an
 * adapter difference, not a timeline difference.
 */
export interface LiveScenario {
  readonly opening: readonly string[];
  readonly replies: readonly LiveReply[];
  readonly steps: readonly LiveStep[];
}

type CompletionState = "idle" | "running" | "complete" | "failed";

interface RunTracker {
  apply(event: ConversationEvent): void;
  requestCompletion(): void;
  runCompletion(): Promise<void>;
  state(): ConversationState;
  micAllowed(): boolean;
  snapshot(micSamples: readonly boolean[]): ParitySnapshot;
}

/**
 * The state machine shared by every driver.
 *
 * Completion owns the terminal status: a provider `done` that arrives before
 * the browser-side save and close is held until completion succeeds, so the
 * status sequence is always `finishing` then `done`. A failed save or close
 * keeps the call un-done even if the provider later reports `done`, which is
 * what the production hook does.
 */
function createRunTracker(
  script: ParityScript,
  adapter: ConversationAdapter,
): RunTracker {
  let state = initialConversationState();
  const statuses: ConversationStatus[] = ["idle"];
  const halfDuplexViolations: string[] = [];
  const errors: string[] = [];
  let completion: CompletionState = "idle";
  let completionRequested = false;
  let deferredDone = false;
  let closing: string | null = null;

  const apply = (event: ConversationEvent): void => {
    if (event.type === "turnCommitted" && state.speaking) {
      halfDuplexViolations.push(
        `turnCommitted while speaking: ${JSON.stringify(event.text)}`,
      );
    }

    if (event.type === "done") {
      if (completion === "failed") return;
      if (completion === "idle" || completion === "running") {
        if (completion === "idle") completionRequested = true;
        deferredDone = true;
        return;
      }
    }

    state = reduceConversation(state, event);
    if (event.type === "error") errors.push(event.error.message);
    if (event.type === "readyToFinish" && completion === "idle") {
      completionRequested = true;
    }
    const last = statuses[statuses.length - 1];
    if (state.status !== last) statuses.push(state.status);
  };

  const runCompletion = async (): Promise<void> => {
    if (!completionRequested || completion !== "idle") return;
    completionRequested = false;
    completion = "running";
    apply({ type: "status", status: "finishing" });

    try {
      await script.complete();
    } catch (cause) {
      completion = "failed";
      apply({ type: "error", error: errorInfo("complete", cause) });
      return;
    }

    // The closing is recorded before the call so a rejected finish still shows
    // exactly which sentence was attempted.
    closing = script.closing;
    try {
      await adapter.finish(script.closing);
      completion = "complete";
      if (deferredDone && state.status !== "done") apply({ type: "done" });
      deferredDone = false;
    } catch (cause) {
      completion = "failed";
      apply({ type: "error", error: errorInfo("finish", cause) });
    }
  };

  return {
    apply,
    requestCompletion(): void {
      if (completion === "idle") completionRequested = true;
    },
    runCompletion,
    state: () => state,
    micAllowed: () => micAllowed(state),
    snapshot(micSamples: readonly boolean[]): ParitySnapshot {
      const transcript = overlayModel(state.lines).lines.map(
        (line) => `${line.speaker}: ${line.text}`,
      );

      return {
        statuses,
        transcript,
        candidateBeforeOpening: candidateSpokeFirst(state),
        micIntervals: intervalsFrom(micSamples),
        committedTurns: state.committedTurns.map((turn) => ({
          text: turn.text,
          source: turn.source,
          id: turn.id ?? null,
        })),
        halfDuplexViolations,
        closing,
        done: state.status === "done" && completion === "complete",
        errors,
      };
    },
  };
}

/**
 * Drive `state.ts` and `projection.ts` through one timeline.
 *
 * The scripted adapter is started with the script's own greeting and
 * `asksReady` flag. A `readyToFinish` event triggers the same order the hook
 * uses: save (`script.complete`) first, then `adapter.finish(script.closing)`.
 * A failed save never reaches the close, and a failed close never emits `done`.
 */
export async function runConversation(
  script: ParityScript,
  timeline: readonly TimelineStep[],
  options: RunConversationOptions = {},
): Promise<ParitySnapshot> {
  const providerEvents = timeline
    .filter((step): step is EventStep => step.type === "event")
    .map((step) => step.event);
  const adapter = createScriptedAdapter(providerEvents, {
    kind: script.kind,
    fail: options.fail,
  });

  const tracker = createRunTracker(script, adapter);
  const unsubscribe = adapter.subscribe(tracker.apply);
  const micSamples: boolean[] = [];

  const startInput: ConversationStart = {
    candidateName: script.candidateName,
    greeting: script.greeting(script.candidateName),
    asksReady: script.asksReady,
  };

  try {
    try {
      await adapter.start(startInput);
    } catch (cause) {
      tracker.apply({ type: "error", error: errorInfo("start", cause) });
    }
    micSamples.push(tracker.micAllowed());

    for (let index = 0; index < timeline.length; index += 1) {
      const step = timeline[index]!;
      switch (step.type) {
        case "event": {
          const emitted = adapter.emitNext();
          if (emitted !== step.event) {
            throw new Error(
              `Timeline event at step ${index} was not replayed in order.`,
            );
          }
          break;
        }
        case "mic": {
          try {
            await adapter.setMic(step.on);
            tracker.apply({
              type: "status",
              status: statusAfterMic(tracker.state(), step.on),
            });
          } catch (cause) {
            tracker.apply({ type: "error", error: errorInfo("setMic", cause) });
          }
          break;
        }
        case "mute": {
          try {
            await adapter.flushSpoken();
          } catch (cause) {
            tracker.apply({
              type: "error",
              error: errorInfo("flushSpoken", cause),
            });
          }
          try {
            await adapter.setMic(false);
            tracker.apply({
              type: "status",
              status: statusAfterMic(tracker.state(), false),
            });
          } catch (cause) {
            tracker.apply({ type: "error", error: errorInfo("setMic", cause) });
          }
          break;
        }
        case "typed": {
          try {
            await adapter.commitTurn(step.text, "typed");
          } catch (cause) {
            tracker.apply({
              type: "error",
              error: errorInfo("commitTurn", cause),
            });
          }
          break;
        }
      }

      await tracker.runCompletion();
      micSamples.push(tracker.micAllowed());
    }
  } finally {
    unsubscribe();
    await adapter.dispose();
  }

  return tracker.snapshot(micSamples);
}

/* -------------------------------------------------------------------------- */
/* Real adapters                                                               */
/* -------------------------------------------------------------------------- */

interface LiveDriver {
  readonly adapter: ConversationAdapter;
  /** Deliver whatever the surface speaks before the first gesture. */
  begin(): Promise<void>;
  /** Apply one gesture or provider frame. */
  perform(step: LiveStep): Promise<void>;
}

/**
 * Fake composed transport: an in-process ASR+TTS provider.
 *
 * It returns the scenario opening, answers each submission with the next
 * scripted reply, and lets the harness stream candidate captions through the
 * capture handlers exactly as a provider would. Nothing is imported from the
 * network stack; the real `createComposedAdapter` does all the work.
 */
function createComposedTransportPort(scenario: LiveScenario): {
  readonly transport: ComposedTransport;
  caption(turn: LiveTurn): void;
} {
  let handlers: ComposedCaptureHandlers | null = null;
  let buffer: { text: string; itemId?: string } | null = null;
  let replyIndex = 0;

  const session: ComposedCaptureSession = {
    async finalize() {
      const line = buffer;
      buffer = null;
      return line;
    },
    async stop() {
      handlers = null;
    },
  };

  function deliver(turn: LiveTurn): void {
    const text = turn.text.trim();
    if (text.length === 0) {
      if (turn.final) buffer = null;
    } else if (turn.itemId === undefined) {
      buffer = { text };
    } else {
      buffer = { text, itemId: turn.itemId };
    }
    handlers?.onCaption({
      text: turn.text,
      final: turn.final,
      ...(turn.itemId === undefined ? {} : { itemId: turn.itemId }),
    });
  }

  const transport: ComposedTransport = {
    async open(): Promise<ComposedOpening> {
      return {
        utterances: scenario.opening.map(
          (text, index): ComposedUtterance => ({
            text,
            itemId: `opening-${index + 1}`,
          }),
        ),
      };
    },
    async submitTurn(): Promise<ComposedReply> {
      const reply = scenario.replies[replyIndex];
      replyIndex += 1;
      if (reply === undefined) return { utterances: [], endCall: false };
      return {
        utterances: [{ text: reply.text, itemId: `reply-${replyIndex}` }],
        endCall: reply.endCall ?? false,
      };
    },
    async speak(): Promise<void> {},
    async startCapture(next): Promise<ComposedCaptureSession> {
      handlers = next;
      buffer = null;
      return session;
    },
    async speakClosing(): Promise<void> {},
    async dispose(): Promise<void> {
      handlers = null;
      buffer = null;
    },
  };

  return {
    transport,
    caption(turn: LiveTurn): void {
      deliver(turn);
    },
  };
}

function createComposedDriver(
  script: ParityScript,
  scenario: LiveScenario,
): LiveDriver {
  const port = createComposedTransportPort(scenario);
  let commitCount = 0;
  const adapter = createComposedAdapter({
    kind: script.kind,
    candidateName: script.candidateName,
    transport: () => port.transport,
    createId: () => `commit-${(commitCount += 1)}`,
  });

  return {
    adapter,
    async begin(): Promise<void> {},
    async perform(step: LiveStep): Promise<void> {
      switch (step.type) {
        case "mic":
          await adapter.setMic(step.on);
          break;
        case "mute":
          await adapter.flushSpoken();
          await adapter.setMic(false);
          break;
        case "typed":
          await adapter.commitTurn(step.text, "typed");
          break;
        case "candidate":
          port.caption(step.turn);
          break;
        case "done":
          // The composed surface has no provider done packet; completion is
          // driven by the harness exactly as the hook drives `finish`.
          break;
      }
    },
  };
}

interface RealtimeCaptionFrame {
  readonly speaker: "interviewer" | "candidate";
  readonly text: string;
  readonly itemId?: string;
  readonly final: boolean;
}

/**
 * Fake realtime room: an in-process speech-to-speech worker.
 *
 * The room emits the same caption frames the worker publishes, so the real
 * `createRealtimeAdapter` sees a faithful connection without a LiveKit server.
 */
function createFakeRealtimeRoom(): {
  readonly room: RealtimeRoom;
  caption(frame: RealtimeCaptionFrame): void;
  done(): void;
} {
  const listeners = new Map<
    RealtimeRoomEvent,
    Set<RealtimeRoomListener>
  >();

  function emit(event: RealtimeRoomEvent, ...args: unknown[]): void {
    for (const listener of [...(listeners.get(event) ?? [])]) {
      listener(...args);
    }
  }

  function send(payload: Record<string, unknown>): void {
    const data = new TextEncoder().encode(JSON.stringify(payload));
    emit(
      REALTIME_ROOM_EVENT.dataReceived,
      data,
      undefined,
      undefined,
      CAPTION_TOPIC,
    );
  }

  const room: RealtimeRoom = {
    localParticipant: {
      identity: "candidate-harness",
      async setMicrophoneEnabled(): Promise<void> {},
      async publishData(): Promise<unknown> {
        return undefined;
      },
    },
    audioPlaybackBlocked: false,
    async startAudio(): Promise<void> {},
    async connect(): Promise<void> {},
    async disconnect(): Promise<void> {},
    registerTextStreamHandler(): void {},
    unregisterTextStreamHandler(): void {},
    on(event, listener): void {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set<RealtimeRoomListener>();
        listeners.set(event, set);
      }
      set.add(listener);
    },
    off(event, listener): void {
      listeners.get(event)?.delete(listener);
    },
  };

  return {
    room,
    caption(frame: RealtimeCaptionFrame): void {
      send({
        speaker: frame.speaker === "interviewer" ? "agent" : "candidate",
        text: frame.text,
        isFinal: frame.final,
        ...(frame.itemId === undefined ? {} : { itemId: frame.itemId }),
      });
    },
    done(): void {
      send({ done: true });
    },
  };
}

function createRealtimeDriver(
  script: ParityScript,
  scenario: LiveScenario,
): LiveDriver {
  const fake = createFakeRealtimeRoom();
  const adapter = createRealtimeAdapter({
    kind: script.kind,
    candidateName: script.candidateName,
    room: fake.room,
  });
  let replyIndex = 0;

  function speakNextReply(): void {
    const reply = scenario.replies[replyIndex];
    replyIndex += 1;
    if (reply === undefined) return;
    fake.caption({
      speaker: "interviewer",
      text: reply.text,
      itemId: `reply-${replyIndex}`,
      final: true,
    });
  }

  return {
    adapter,
    async begin(): Promise<void> {
      scenario.opening.forEach((text, index) => {
        fake.caption({
          speaker: "interviewer",
          text,
          itemId: `opening-${index + 1}`,
          final: true,
        });
      });
    },
    async perform(step: LiveStep): Promise<void> {
      switch (step.type) {
        case "mic":
          await adapter.setMic(step.on);
          break;
        case "mute":
          await adapter.flushSpoken();
          await adapter.setMic(false);
          break;
        case "typed":
          await adapter.commitTurn(step.text, "typed");
          speakNextReply();
          break;
        case "candidate":
          fake.caption({
            speaker: "candidate",
            text: step.turn.text,
            final: step.turn.final,
            ...(step.turn.itemId === undefined
              ? {}
              : { itemId: step.turn.itemId }),
          });
          if (step.turn.final) speakNextReply();
          break;
        case "done":
          fake.done();
          break;
      }
    },
  };
}

async function runLiveConversation(
  script: ParityScript,
  scenario: LiveScenario,
  driver: LiveDriver,
): Promise<ParitySnapshot> {
  const tracker = createRunTracker(script, driver.adapter);
  const unsubscribe = driver.adapter.subscribe(tracker.apply);
  const micSamples: boolean[] = [];

  const startInput: ConversationStart = {
    candidateName: script.candidateName,
    greeting: script.greeting(script.candidateName),
    asksReady: script.asksReady,
  };

  try {
    try {
      await driver.adapter.start(startInput);
      await driver.begin();
    } catch (cause) {
      tracker.apply({ type: "error", error: errorInfo("start", cause) });
    }
    micSamples.push(tracker.micAllowed());

    for (const step of scenario.steps) {
      try {
        await driver.perform(step);
      } catch (cause) {
        tracker.apply({ type: "error", error: errorInfo(step.type, cause) });
      }

      if (step.type === "mic") {
        tracker.apply({
          type: "status",
          status: statusAfterMic(tracker.state(), step.on),
        });
      } else if (step.type === "mute") {
        tracker.apply({
          type: "status",
          status: statusAfterMic(tracker.state(), false),
        });
      } else if (step.type === "done") {
        tracker.requestCompletion();
      }

      await tracker.runCompletion();
      micSamples.push(tracker.micAllowed());
    }
  } finally {
    unsubscribe();
    await driver.adapter.dispose();
  }

  return tracker.snapshot(micSamples);
}

/** Drive the real composed adapter through a fake in-process transport. */
export function runComposedConversation(
  script: ParityScript,
  scenario: LiveScenario,
): Promise<ParitySnapshot> {
  return runLiveConversation(
    script,
    scenario,
    createComposedDriver(script, scenario),
  );
}

/** Drive the real realtime adapter through a fake in-process room. */
export function runRealtimeConversation(
  script: ParityScript,
  scenario: LiveScenario,
): Promise<ParitySnapshot> {
  return runLiveConversation(
    script,
    scenario,
    createRealtimeDriver(script, scenario),
  );
}

/* -------------------------------------------------------------------------- */
/* Comparison                                                                  */
/* -------------------------------------------------------------------------- */

const SNAPSHOT_FIELDS = [
  "statuses",
  "transcript",
  "candidateBeforeOpening",
  "micIntervals",
  "committedTurns",
  "halfDuplexViolations",
  "closing",
  "done",
  "errors",
] as const;

export type SnapshotField = (typeof SNAPSHOT_FIELDS)[number];

/**
 * The only differences a comparison may waive. Every flag is data: an
 * unlisted difference always fails, and an unknown key is an error rather
 * than a silent typo that waives nothing (or everything).
 */
export type AllowedDifferences = Partial<Record<SnapshotField, boolean>>;

export interface AssertSameBehaviourOptions {
  readonly allow?: AllowedDifferences;
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function formatValue(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Assert that two snapshots describe the same behaviour.
 *
 * `allow` names the permitted differences:
 *
 *   assertSameBehaviour(planner, interviewer, { allow: { closing: true } });
 *
 * That is the complete list used by the parity suite: the two surfaces
 * legitimately speak different closing sentences. Nothing else is waived.
 */
export function assertSameBehaviour(
  left: ParitySnapshot,
  right: ParitySnapshot,
  options: AssertSameBehaviourOptions = {},
): void {
  const allow = options.allow ?? {};

  for (const key of Object.keys(allow)) {
    if (!(SNAPSHOT_FIELDS as readonly string[]).includes(key)) {
      throw new Error(
        `Unknown allowed difference ${JSON.stringify(key)}. Known fields: ${SNAPSHOT_FIELDS.join(", ")}.`,
      );
    }
  }

  const differences: string[] = [];
  for (const field of SNAPSHOT_FIELDS) {
    if (allow[field]) continue;
    if (!sameValue(left[field], right[field])) {
      differences.push(
        `${field}:\n  - ${formatValue(left[field])}\n  + ${formatValue(right[field])}`,
      );
    }
  }

  if (differences.length === 0) return;

  const allowed = SNAPSHOT_FIELDS.filter((field) => allow[field]);
  throw new Error(
    [
      `Conversation parity failed with ${differences.length} difference(s).`,
      ...differences,
      allowed.length > 0
        ? `Allowed differences: ${allowed.join(", ")}.`
        : "Allowed differences: none.",
    ].join("\n"),
  );
}

/**
 * Compare the observable behaviour of the two real adapters.
 *
 * Status cadence and commit identities are intentionally excluded: composed
 * emits the richer thinking/speaking status machine while realtime leaves that
 * narration to the worker, and each transport mints its own ids. Every line,
 * every committed answer (text and source, in order), the mic policy, the
 * closing and completion must match exactly.
 */
export function assertSameLiveBehaviour(
  composed: ParitySnapshot,
  realtime: ParitySnapshot,
): void {
  const differences: string[] = [];
  const fields = [
    "transcript",
    "candidateBeforeOpening",
    "micIntervals",
    "halfDuplexViolations",
    "closing",
    "done",
    "errors",
  ] as const;

  for (const field of fields) {
    if (!sameValue(composed[field], realtime[field])) {
      differences.push(
        `${field}:\n  - ${formatValue(composed[field])}\n  + ${formatValue(realtime[field])}`,
      );
    }
  }

  const commits = (snapshot: ParitySnapshot) =>
    snapshot.committedTurns.map((turn) => ({
      text: turn.text,
      source: turn.source,
    }));
  if (!sameValue(commits(composed), commits(realtime))) {
    differences.push(
      `committedTurns (text/source):\n  - ${formatValue(commits(composed))}\n  + ${formatValue(commits(realtime))}`,
    );
  }

  if (differences.length === 0) return;

  throw new Error(
    [
      `Real adapter parity failed with ${differences.length} difference(s).`,
      ...differences,
    ].join("\n"),
  );
}
