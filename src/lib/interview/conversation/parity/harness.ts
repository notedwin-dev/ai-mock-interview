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
 * - `commitTurn` posts once; it does not echo a second answer.
 * - `flushSpoken` submits the candidate words already delivered (a partial
 *   buffer included) and clears them; a second flush or an empty buffer emits
 *   nothing. That is what makes "mute submits" testable.
 * - `setMic(false)` only records that capture stopped. Committing is the
 *   caller's decision.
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
    // cannot post the same words twice.
    if (
      event.type === "turnCommitted" &&
      buffer !== null &&
      buffer.text === event.text.trim()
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

  let state = initialConversationState();
  const statuses: ConversationStatus[] = ["idle"];
  const halfDuplexViolations: string[] = [];
  const errors: string[] = [];
  let completion:
    | "idle"
    | "running"
    | "complete"
    | "failed" = "idle";
  let completionRequested = false;
  let closing: string | null = null;

  const apply = (event: ConversationEvent): void => {
    if (event.type === "turnCommitted" && state.speaking) {
      halfDuplexViolations.push(
        `turnCommitted while speaking: ${JSON.stringify(event.text)}`,
      );
    }
    state = reduceConversation(state, event);
    if (event.type === "error") errors.push(event.error.message);
    if (
      (event.type === "readyToFinish" || event.type === "done") &&
      completion === "idle"
    ) {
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
    } catch (cause) {
      completion = "failed";
      apply({ type: "error", error: errorInfo("finish", cause) });
    }
  };

  const unsubscribe = adapter.subscribe(apply);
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
      apply({ type: "error", error: errorInfo("start", cause) });
    }
    micSamples.push(micAllowed(state));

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
            apply({ type: "status", status: statusAfterMic(state, step.on) });
          } catch (cause) {
            apply({ type: "error", error: errorInfo("setMic", cause) });
          }
          break;
        }
        case "mute": {
          try {
            await adapter.flushSpoken();
          } catch (cause) {
            apply({ type: "error", error: errorInfo("flushSpoken", cause) });
          }
          try {
            await adapter.setMic(false);
            apply({ type: "status", status: statusAfterMic(state, false) });
          } catch (cause) {
            apply({ type: "error", error: errorInfo("setMic", cause) });
          }
          break;
        }
        case "typed": {
          try {
            await adapter.commitTurn(step.text, "typed");
          } catch (cause) {
            apply({ type: "error", error: errorInfo("commitTurn", cause) });
          }
          break;
        }
      }

      await runCompletion();
      micSamples.push(micAllowed(state));
    }
  } finally {
    unsubscribe();
    await adapter.dispose();
  }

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
    done: state.status === "done",
    errors,
  };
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
