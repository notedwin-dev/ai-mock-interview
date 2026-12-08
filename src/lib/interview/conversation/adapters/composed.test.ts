import { describe, expect, it } from "vitest";
import type {
  ConversationEvent,
  ConversationKind,
  ConversationStatus,
} from "../contract";
import {
  ComposedAdapterError,
  ComposedTransportError,
  createComposedAdapter,
  flushableText,
  mapComposedError,
  nextCommitIdentity,
  type ComposedCaptureHandlers,
  type ComposedCaptureSession,
  type ComposedReply,
  type ComposedTransport,
  type ComposedTurnInput,
  type ComposedHistoryTurn,
  type ComposedUtterance,
} from "./composed";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (cause: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  opening?: ComposedUtterance[];
  /** Turns restored on a reload; rendered, never spoken. */
  history?: ComposedHistoryTurn[];
  reply?: ComposedReply;
  submitFailures?: number;
  openError?: unknown;
  /** How many `open` calls reject; defaults to every call when `openError` is set. */
  openFailures?: number;
  /** Rejects the first `speak` call with this cause. */
  speakError?: unknown;
  finalizeQueue?: Array<{ text: string; itemId?: string } | null>;
  /** How many `finalize` calls reject as a refused upload. */
  finalizeFailures?: number;
  /** Per-`finalize` hold: the nth entry blocks the nth upload. */
  finalizeWaits?: Array<Promise<void>>;
  /** How many `startCapture` calls reject as a refused microphone. */
  startCaptureFailures?: number;
  /** Successful starts to allow before `startCaptureFailures` begin. */
  startCaptureFailuresAfter?: number;
  /** Per-text submission failures, consumed like `submitFailures`. */
  submitTextFailures?: Record<string, number>;
  /**
   * Per-`submitTurn` cause: the nth entry is thrown (null/undefined means the
   * call behaves normally). Lets a test pick the exact error code, including
   * one the transport does not know about yet.
   */
  submitErrors?: Array<unknown | undefined>;
  speakClosing?: boolean;
  /** Per-`speak` hold: the nth entry blocks the nth interviewer utterance. */
  speakWaits?: Array<Promise<void>>;
  /**
   * Whether the fake transport reports an audible start for a `speak`. Set
   * false to model a TTS request that is still in flight (or one that fails
   * before audio) and drive the start with `startAudio(index)`.
   */
  speakStartsAudio?: boolean;
  /** Per-`submitTurn` hold: the nth entry blocks the nth submission. */
  submitWaits?: Array<Promise<void>>;
  /**
   * Model a transport that keeps its capture registration until `stop()`:
   * `finalize()` does not release it, so a second `startCapture()` before a
   * `stop()` is refused as capture_busy (the planner transport does this).
   */
  captureBusy?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const events: ConversationEvent[] = [];
  const calls = {
    factoryKind: null as ConversationKind | null,
    open: [] as Array<{ candidateName: string | null; greeting: string; asksReady: boolean }>,
    submit: [] as ComposedTurnInput[],
    speak: [] as string[],
    speakClosing: [] as string[],
    startCapture: 0,
    finalize: 0,
    stop: 0,
    dispose: 0,
  };
  let submitFailures = options.submitFailures ?? 0;
  let openFailures =
    options.openError !== undefined
      ? (options.openFailures ?? Number.POSITIVE_INFINITY)
      : 0;
  let speakError = options.speakError;
  const speakStartsAudio = options.speakStartsAudio ?? true;
  const pendingStarts = new Map<number, () => void>();
  let handlers: ComposedCaptureHandlers | null = null;
  let gate: Promise<void> | null = null;
  const speakStarted = deferred();
  const submitStarted = deferred();
  const speakWaits = [...(options.speakWaits ?? [])];
  const submitWaits = [...(options.submitWaits ?? [])];
  const finalizeQueue = [...(options.finalizeQueue ?? [])];
  let finalizeFailures = options.finalizeFailures ?? 0;
  const finalizeWaits = [...(options.finalizeWaits ?? [])];
  let startCaptureFailures = options.startCaptureFailures ?? 0;
  let startCaptureCount = 0;
  const submitTextFailures = { ...(options.submitTextFailures ?? {}) };
  const submitErrors = [...(options.submitErrors ?? [])];
  const speakStartedAt = new Map<number, ReturnType<typeof deferred<void>>>();

  function speakSignal(index: number): ReturnType<typeof deferred<void>> {
    let signal = speakStartedAt.get(index);
    if (!signal) {
      signal = deferred();
      speakStartedAt.set(index, signal);
    }
    return signal;
  }

  let session = createSession();
  let captureRegistered = false;
  /** A fresh session per capture start, so a restart is visible in `stop`. */
  type HarnessSession = ComposedCaptureSession & { stopped: boolean };
  function createSession(): HarnessSession {
    const created: HarnessSession = {
      stopped: false,
      async finalize() {
        calls.finalize += 1;
        const wait = finalizeWaits.shift();
        if (wait) await wait;
        if (finalizeFailures > 0) {
          finalizeFailures -= 1;
          throw new ComposedTransportError(
            "asr_refused",
            "The recording could not be transcribed.",
            true,
          );
        }
        return finalizeQueue.length > 0 ? finalizeQueue.shift() ?? null : null;
      },
      async stop() {
        calls.stop += 1;
        created.stopped = true;
      },
    };
    return created;
  }

  const transport: ComposedTransport = {
    async open(input) {
      calls.open.push(input);
      if (options.openError && openFailures > 0) {
        openFailures -= 1;
        throw options.openError;
      }
      return {
        utterances: options.opening ?? [{ text: "Welcome." }],
        ...(options.history ? { history: options.history } : {}),
      };
    },
    async submitTurn(input) {
      submitStarted.resolve();
      calls.submit.push(input);
      const wait = submitWaits.shift();
      if (wait) await wait;
      const submitError = submitErrors.shift();
      if (submitError) throw submitError;
      const textFailures = submitTextFailures[input.text] ?? 0;
      if (textFailures > 0) {
        submitTextFailures[input.text] = textFailures - 1;
        throw new ComposedTransportError(
          "provider_rejected",
          "The provider rejected that turn.",
          true,
        );
      }
      if (submitFailures > 0) {
        submitFailures -= 1;
        throw new ComposedTransportError(
          "provider_rejected",
          "The provider rejected that turn.",
          true,
        );
      }
      return options.reply ?? { utterances: [], endCall: false };
    },
    async speak(utterance, speakOptions) {
      calls.speak.push(utterance.text);
      const index = calls.speak.length - 1;
      speakSignal(index).resolve();
      if (speakStartsAudio) {
        speakOptions.onStart?.();
      } else if (speakOptions.onStart) {
        pendingStarts.set(index, speakOptions.onStart);
      }
      const wait = speakWaits.length > 0 ? speakWaits.shift() : gate;
      if (wait) {
        speakStarted.resolve();
        await wait;
      }
      if (speakError !== undefined) {
        const cause = speakError;
        speakError = undefined;
        throw cause;
      }
    },
    async startCapture(next) {
      startCaptureCount += 1;
      if (
        startCaptureCount > (options.startCaptureFailuresAfter ?? 0) &&
        startCaptureFailures > 0
      ) {
        startCaptureFailures -= 1;
        throw new ComposedTransportError(
          "mic_failed",
          "The microphone could not be started.",
          true,
        );
      }
      if (options.captureBusy && captureRegistered && !session.stopped) {
        throw new ComposedTransportError(
          "capture_busy",
          "The microphone is already active.",
          false,
        );
      }
      calls.startCapture += 1;
      handlers = next;
      session = createSession();
      captureRegistered = true;
      return session;
    },
    async dispose() {
      calls.dispose += 1;
    },
  };
  if (options.speakClosing) {
    transport.speakClosing = async (closing) => {
      calls.speakClosing.push(closing);
    };
  }

  const ids = ["id-1", "id-2", "id-3"];
  const adapter = createComposedAdapter({
    kind: "planner",
    candidateName: "Sam",
    transport: (kind) => {
      calls.factoryKind = kind;
      return transport;
    },
    createId: () => ids.shift() ?? `id-${calls.submit.length + 10}`,
  });
  adapter.subscribe((event) => events.push(event));

  return {
    adapter,
    events,
    calls,
    session,
    handlers: () => handlers,
    setGate(next: Promise<void>) {
      gate = next;
    },
    speakStarted,
    submitStarted,
    speakStartedAt(index: number): Promise<void> {
      return speakSignal(index).promise;
    },
    /** Model the transport reporting that utterance `index` is now audible. */
    startAudio(index: number) {
      const start = pendingStarts.get(index);
      pendingStarts.delete(index);
      start?.();
    },
  };
}

function types(events: ConversationEvent[]): string[] {
  return events.map((event) => event.type);
}

function statuses(events: ConversationEvent[]): ConversationStatus[] {
  return events
    .filter(
      (event): event is Extract<ConversationEvent, { type: "status" }> =>
        event.type === "status",
    )
    .map((event) => event.status);
}

describe("createComposedAdapter start", () => {
  it("speaks the greeting and first question in order without a candidate line", async () => {
    const h = harness({
      opening: [
        { text: "Welcome to your mock interview." },
        { text: "Tell me about yourself." },
      ],
    });

    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Welcome to your mock interview.",
      asksReady: false,
    });

    expect(h.calls.factoryKind).toBe("planner");
    expect(h.calls.open).toEqual([
      {
        candidateName: "Sam",
        greeting: "Welcome to your mock interview.",
        asksReady: false,
      },
    ]);
    expect(h.calls.speak).toEqual([
      "Welcome to your mock interview.",
      "Tell me about yourself.",
    ]);

    expect(types(h.events)).toEqual([
      "status",
      "status",
      "opening",
      "reply",
      "speaking",
      "status",
      "speaking",
      "status",
    ]);
    expect(h.events[0]).toEqual({ type: "status", status: "connecting" });
    expect(h.events[1]).toEqual({ type: "status", status: "ready" });
    expect(h.events[2]).toEqual({
      type: "opening",
      text: "Welcome to your mock interview.",
    });
    expect(h.events[3]).toEqual({
      type: "reply",
      text: "Tell me about yourself.",
    });
    expect(statuses(h.events)).toEqual([
      "connecting",
      "ready",
      "speaking",
      "listening",
    ]);
    expect(h.events.filter((event) => event.type === "caption")).toEqual([]);
    expect(types(h.events)).not.toContain("turnCommitted");
  });

  it("starts only once when the hook calls start twice", async () => {
    const h = harness();
    await Promise.all([
      h.adapter.start({ candidateName: null, greeting: "Hello", asksReady: true }),
      h.adapter.start({ candidateName: null, greeting: "Hello", asksReady: true }),
    ]);
    expect(h.calls.open).toHaveLength(1);
  });

  it("surfaces an opening failure as a retryable error and allows a retry", async () => {
    const h = harness({
      openError: new Error("https://example.test/?token=secret"),
      openFailures: 1,
    });
    await expect(
      h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false }),
    ).rejects.toBeInstanceOf(ComposedAdapterError);

    const error = h.events.find(
      (event): event is Extract<ConversationEvent, { type: "error" }> =>
        event.type === "error",
    );
    expect(error?.error).toEqual({
      code: "open_failed",
      message: "The conversation could not start.",
      retryable: true,
    });
    expect(JSON.stringify(h.events)).not.toContain("secret");

    // The rejected start promise must not be retained: a retry has to reach
    // the transport again and deliver the opening.
    await h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false });
    expect(h.calls.open).toHaveLength(2);
    expect(h.events).toContainEqual({ type: "opening", text: "Welcome." });
    expect(statuses(h.events)).toContain("ready");
  });
});

  it("restores a reloaded transcript without speaking or reposting it", async () => {
    const h = harness({
      opening: [],
      history: [
        { speaker: "interviewer", text: "Welcome back.", itemId: "m1" },
        { speaker: "candidate", text: "I already said this.", itemId: "m2" },
      ],
    });

    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });

    // Nothing is spoken again and nothing is posted again.
    expect(h.calls.speak).toEqual([]);
    expect(h.calls.submit).toEqual([]);
    expect(h.events).toContainEqual({
      type: "caption",
      speaker: "interviewer",
      text: "Welcome back.",
      itemId: "m1",
      final: true,
    });
    expect(h.events).toContainEqual({
      type: "turnCommitted",
      text: "I already said this.",
      source: "voice",
      id: "voice:m2",
    });
    expect(statuses(h.events)).toContain("listening");
    expect(h.events.some((event) => event.type === "error")).toBe(false);
  });

  it("pins the first answer after a history-only reload to the restored question", async () => {
    const h = harness({
      opening: [],
      history: [
        { speaker: "interviewer", text: "First question?", itemId: "m1", unitId: "unit-1" },
        { speaker: "candidate", text: "First answer.", itemId: "m2" },
        {
          speaker: "interviewer",
          text: "Second question?",
          itemId: "m3",
          unitId: "unit-2",
        },
      ],
    });

    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    // No live utterance carries a unit, so the last restored interviewer row
    // must seed it. Without that the server's stale-unit guard is skipped.
    await h.adapter.commitTurn("After the reload", "typed");

    expect(h.calls.submit[0]?.expectedUnitId).toBe("unit-2");
  });

  it("pins each answer to the unit of the question on screen", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.commitTurn("my first answer", "typed");
    await h.adapter.commitTurn("my second answer", "typed");

    expect(h.calls.submit.map((call) => call.expectedUnitId)).toEqual([
      "unit-1",
      "unit-2",
    ]);
  });

describe("createComposedAdapter commitTurn", () => {
  it("reuses the key of a failed attempt and mints a new key after success", async () => {
    const h = harness({ submitFailures: 1 });

    await expect(h.adapter.commitTurn("Yes", "voice")).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit).toHaveLength(1);
    expect(
      h.events.filter((event) => event.type === "turnCommitted"),
    ).toHaveLength(0);

    await h.adapter.commitTurn("Yes", "voice");
    await h.adapter.commitTurn("Yes", "voice");

    expect(h.calls.submit.map((call) => call.idempotencyKey)).toEqual([
      "id-1",
      "id-1",
      "id-2",
    ]);
    expect(h.calls.submit.map((call) => call.text)).toEqual(["Yes", "Yes", "Yes"]);

    const committed = h.events.filter(
      (event): event is Extract<ConversationEvent, { type: "turnCommitted" }> =>
        event.type === "turnCommitted",
    );
    expect(committed).toEqual([
      { type: "turnCommitted", text: "Yes", source: "voice", id: "id-1" },
      { type: "turnCommitted", text: "Yes", source: "voice", id: "id-2" },
    ]);
  });

  it("speaks the reply and raises readyToFinish only once", async () => {
    const h = harness({
      reply: {
        utterances: [{ text: "Thank you.", itemId: "msg-2" }],
        endCall: true,
      },
    });

    await h.adapter.commitTurn("I am done", "typed");
    await h.adapter.commitTurn("I am done", "typed");

    expect(h.calls.speak).toEqual(["Thank you.", "Thank you."]);
    expect(h.events.filter((event) => event.type === "readyToFinish")).toHaveLength(1);
    expect(
      h.events.filter(
        (event): event is Extract<ConversationEvent, { type: "reply" }> =>
          event.type === "reply",
      ),
    ).toEqual([
      { type: "reply", text: "Thank you.", itemId: "msg-2" },
      { type: "reply", text: "Thank you.", itemId: "msg-2" },
    ]);
  });

  it("treats playback failure as visible but does not discard the turn", async () => {
    const h = harness({
      reply: { utterances: [{ text: "Reply" }], endCall: false },
      speakError: new ComposedTransportError(
        "tts_refused",
        "Stream and unary refused.",
        false,
      ),
    });

    await h.adapter.commitTurn("Hello", "typed");

    // The turn and its reply text are accepted even though playback failed.
    expect(h.calls.submit).toHaveLength(1);
    expect(h.events).toContainEqual({
      type: "turnCommitted",
      text: "Hello",
      source: "typed",
      id: "id-1",
    });
    expect(h.events).toContainEqual({ type: "reply", text: "Reply" });
    // The failure is surfaced from the playback path itself, not only from the
    // mapper: removing the emit in speakAll must fail this test.
    expect(
      h.events.find(
        (event): event is Extract<ConversationEvent, { type: "error" }> =>
          event.type === "error",
      )?.error,
    ).toEqual({
      code: "tts_refused",
      message: "Stream and unary refused.",
      retryable: false,
    });
    expect(statuses(h.events)).not.toContain("error");
  });
});

describe("createComposedAdapter speaking indicator", () => {
  it("stays silent until the transport reports audible audio", async () => {
    const playback = deferred();
    const h = harness({
      opening: [],
      reply: { utterances: [{ text: "Reply" }], endCall: false },
      speakStartsAudio: false,
      speakWaits: [playback.promise],
    });

    const commit = h.adapter.commitTurn("Hello", "typed");
    await h.speakStartedAt(0);

    // The text is already on screen while the speech request is in flight.
    expect(h.events).toContainEqual({ type: "reply", text: "Reply" });
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([]);
    expect(statuses(h.events)).not.toContain("speaking");
    expect(statuses(h.events).at(-1)).toBe("thinking");

    h.startAudio(0);
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
    ]);
    expect(statuses(h.events).at(-1)).toBe("speaking");

    playback.resolve();
    await commit;
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
      { type: "speaking", speaking: false },
    ]);
    expect(statuses(h.events).at(-1)).toBe("listening");
  });

  it("never claims to be speaking when playback fails before audio", async () => {
    const h = harness({
      reply: { utterances: [{ text: "Reply" }], endCall: false },
      speakStartsAudio: false,
      speakError: new ComposedTransportError(
        "tts_refused",
        "Stream and unary refused.",
        false,
      ),
    });

    await h.adapter.commitTurn("Hello", "typed");

    expect(h.events.filter((event) => event.type === "speaking")).toEqual([]);
    expect(statuses(h.events)).not.toContain("speaking");
    // The caller restores the honest resting status instead of leaving a
    // speaking status behind.
    expect(statuses(h.events).at(-1)).toBe("listening");
  });

  it("keeps one start/stop edge across overlapping utterances", async () => {
    const openingGate = deferred();
    const replyGate = deferred();
    const h = harness({
      opening: [{ text: "Greeting" }],
      reply: { utterances: [{ text: "Reply" }], endCall: false },
      speakStartsAudio: false,
      speakWaits: [openingGate.promise, replyGate.promise],
    });
    await h.adapter.setMic(true);

    const start = h.adapter.start({
      candidateName: "Sam",
      greeting: "Greeting",
      asksReady: false,
    });
    await h.speakStartedAt(0);
    h.startAudio(0);
    const commit = h.adapter.commitTurn("Answer", "typed");
    await h.speakStartedAt(1);

    // The opening's audio ended while the reply's speech request is still in
    // flight: the flag must stay on rather than blink off and on again.
    openingGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
    ]);

    // The reply starting later is not a new edge: it joins audible speech.
    h.startAudio(1);
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
    ]);

    replyGate.resolve();
    await Promise.all([start, commit]);
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
      { type: "speaking", speaking: false },
    ]);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });
});

describe("createComposedAdapter mute flush", () => {
  it("submits already spoken words and is a no-op when the buffer is empty", async () => {
    const h = harness({
      finalizeQueue: [null, { text: "  I said this  ", itemId: "asr-1" }],
    });
    await h.adapter.setMic(true);

    await h.adapter.flushSpoken();
    expect(h.calls.submit).toHaveLength(0);
    expect(h.calls.finalize).toBe(1);

    await h.adapter.flushSpoken();
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.submit[0]).toMatchObject({
      text: "I said this",
      source: "voice",
      idempotencyKey: "id-1",
    });
    expect(h.events).toContainEqual({
      type: "turnCommitted",
      text: "I said this",
      source: "voice",
      id: "id-1",
    });
  });

  it("flushes the final partial on stop and ignores late windows", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Trailing words", itemId: "asr-9" }],
    });
    await h.adapter.setMic(true);
    const handlers = h.handlers();
    expect(handlers).not.toBeNull();
    expect(handlers?.isRelayActive()).toBe(true);

    await h.adapter.setMic(false);

    expect(h.calls.finalize).toBe(1);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.submit[0]?.text).toBe("Trailing words");

    handlers?.onCaption({ text: "Late words", final: true, itemId: "asr-10" });
    expect(h.events.filter((event) => event.type === "caption")).toEqual([]);
    expect(statuses(h.events).at(-1)).toBe("ready");
  });

  it("drops capture windows while the interviewer is speaking", async () => {
    const h = harness({
      reply: { utterances: [{ text: "Reply" }], endCall: false },
    });
    await h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false });
    await h.adapter.setMic(true);

    const gate = deferred();
    h.setGate(gate.promise);
    const commit = h.adapter.commitTurn("Answer", "typed");

    await h.speakStarted.promise;
    expect(h.handlers()?.isRelayActive()).toBe(false);

    gate.resolve();
    await commit;
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("stopCapture releases capture without posting or retrying", async () => {
    const h = harness({ finalizeQueue: [{ text: "Unused words" }] });
    await h.adapter.setMic(true);

    await h.adapter.stopCapture();
    expect(h.calls.stop).toBe(1);
    expect(h.calls.finalize).toBe(0);
    expect(h.calls.submit).toHaveLength(0);
    expect(h.handlers()?.isRelayActive()).toBe(false);

    // Idempotent and safe when capture is not running.
    await h.adapter.stopCapture();
    expect(h.calls.stop).toBe(1);
  });

  it("stops capture before waiting for the mute turn request", async () => {
    const gate = deferred();
    const h = harness({
      finalizeQueue: [{ text: "Trailing words", itemId: "asr-9" }],
      submitWaits: [gate.promise],
    });
    await h.adapter.setMic(true);

    const mute = h.adapter.setMic(false);
    await h.submitStarted.promise;
    // The microphone must be released even while the submission is stalled.
    expect(h.calls.stop).toBe(1);

    gate.resolve();
    await mute;
    expect(h.events).toContainEqual({
      type: "turnCommitted",
      text: "Trailing words",
      source: "voice",
      id: "id-1",
    });
  });

  it("retries a failed voice submission from its retained text and key", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Hello there", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);

    await expect(h.adapter.flushSpoken()).rejects.toBeInstanceOf(ComposedAdapterError);
    expect(h.calls.submit).toHaveLength(1);

    // The transcript was consumed by the failed flush; the retry must send the
    // retained words with the same idempotency key instead of a new answer.
    await h.adapter.flushSpoken();
    expect(h.calls.submit.map((call) => call.idempotencyKey)).toEqual(["id-1", "id-1"]);
    expect(h.calls.submit[1]).toMatchObject({
      text: "Hello there",
      source: "voice",
    });
    expect(
      h.events.filter((event) => event.type === "turnCommitted"),
    ).toHaveLength(1);
  });

  it("retries a failed mute submission after the capture session stopped", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Trailing words", itemId: "asr-9" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);

    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(ComposedAdapterError);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.submit).toHaveLength(1);

    // Retrying the mute finds no capture; the retained answer must still post.
    await h.adapter.setMic(false);
    expect(h.calls.submit.map((call) => call.idempotencyKey)).toEqual(["id-1", "id-1"]);
    expect(h.calls.submit[1]).toMatchObject({
      text: "Trailing words",
      source: "voice",
    });
    expect(
      h.events.filter((event) => event.type === "turnCommitted"),
    ).toHaveLength(1);
  });

  it("discardSpoken stops the current capture and resumes listening without submitting", async () => {
    const h = harness();
    await h.adapter.setMic(true);

    // The candidate typed instead of speaking: the buffered voice answer is
    // dropped, but capture must stay open for a later answer.
    await expect(h.adapter.discardSpoken()).resolves.toEqual({ resumed: true });
    // The transcript is not needed, so discard stops rather than finalizes: it
    // never uploads or posts the words the typed answer replaced.
    expect(h.calls.finalize).toBe(0);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.submit).toHaveLength(0);
    expect(h.events.filter((event) => event.type === "turnCommitted")).toHaveLength(0);
    // Stopping closes the provider session, so listening resumes on a new
    // capture rather than pretending the old one is still open.
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);

    // The next mute closes the new capture and posts nothing.
    await h.adapter.setMic(false);
    expect(h.calls.finalize).toBe(1);
    expect(h.calls.stop).toBe(2);
    expect(h.calls.submit).toHaveLength(0);
  });

  it("stops the discarded capture before restarting so the restart is not capture_busy", async () => {
    // A transport whose finalize closes the relay but keeps the capture
    // registered (the planner does this) refuses a second startCapture until
    // stop() runs. A discard that finalized the old session and then started a
    // new one would leave the adapter without a microphone.
    const h = harness({ captureBusy: true });
    await h.adapter.setMic(true);

    await expect(h.adapter.discardSpoken()).resolves.toEqual({ resumed: true });
    expect(h.calls.finalize).toBe(0);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.startCapture).toBe(2);
    expect(h.events.filter((event) => event.type === "error")).toHaveLength(0);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("reports that a discard could not resume capture", async () => {
    const h = harness({
      startCaptureFailures: 1,
      startCaptureFailuresAfter: 1,
    });
    await h.adapter.setMic(true);

    await expect(h.adapter.discardSpoken()).resolves.toEqual({ resumed: false });
    expect(h.calls.stop).toBe(1);
    // The old session was released and the restart attempted, but capture is
    // not listening, so the hook must not show the microphone as on.
    expect(h.handlers()?.isRelayActive()).toBe(false);
    expect(
      h.events.find(
        (event): event is Extract<ConversationEvent, { type: "error" }> =>
          event.type === "error",
      )?.error.code,
    ).toBe("mic_failed");
  });

  it("reports no resume when a discard has no capture to restart", async () => {
    const h = harness();
    await expect(h.adapter.discardSpoken()).resolves.toEqual({ resumed: false });
    expect(h.calls.startCapture).toBe(0);
  });

  it("keeps an earlier answer that is still owed when a later capture is discarded", async () => {
    const h = harness({
      finalizeQueue: [{ text: "First answer", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(ComposedAdapterError);
    expect(h.calls.submit).toHaveLength(1);

    // Turning the microphone back on resends the owed answer before opening a
    // new capture: the transcript was consumed, so only the retained words are
    // left and they must not wait for the next mute.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "First answer",
      source: "voice",
      idempotencyKey: "id-1",
    });

    // A later capture is replaced by a typed answer and discarded. Discarding
    // stops that capture without uploading, so it never submits its words and
    // cannot replace the answer already delivered.
    await h.adapter.discardSpoken();
    expect(h.calls.finalize).toBe(1);
    expect(h.calls.submit).toHaveLength(2);

    // The next mute has nothing owed and nothing spoken.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(2);
  });

  it("keeps a refused capture upload retryable instead of destroying the audio", async () => {
    const h = harness({
      finalizeQueue: [{ text: "I said this", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.setMic(true);

    // The upload is refused: the mute must fail visibly, but the session that
    // holds the only copy of the answer must stay open. The hook shows the
    // microphone as off after the failure, so the retained session must stop
    // forwarding audio at the same moment; only the upload is retryable.
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    expect(h.calls.finalize).toBe(1);
    expect(h.calls.stop).toBe(0);
    expect(h.calls.submit).toHaveLength(0);
    expect(h.handlers()?.isRelayActive()).toBe(false);

    // Retry finalizes the same session again and posts the same audio.
    await h.adapter.setMic(false);
    expect(h.calls.finalize).toBe(2);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.submit[0]).toMatchObject({
      text: "I said this",
      source: "voice",
    });
  });

  it("submits a retained answer before turning the microphone back on", async () => {
    const h = harness({
      finalizeQueue: [{ text: "I said this", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    expect(h.handlers()?.isRelayActive()).toBe(false);

    // The hook keeps the microphone off after the refusal. Pressing it back on
    // must settle the retained recording first: the transport still holds the
    // only capture, so a second start would be capture_busy (and dropping the
    // session would lose the answer).
    await h.adapter.setMic(true);
    expect(h.calls.finalize).toBe(2);
    expect(h.calls.stop).toBe(1);
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.submit[0]).toMatchObject({
      text: "I said this",
      source: "voice",
    });
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("keeps a normal retry of a refused recording on the same unit", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });

    // Without a typed answer in between the conversation is still on unit-1;
    // the retry of the same recording must stay valid against that unit.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.submit[0]).toMatchObject({
      text: "My first answer",
      source: "voice",
      expectedUnitId: "unit-1",
    });
  });

  it("keeps a refused recording on its unit when the mute is retried after the unit advanced", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    await h.adapter.commitTurn("Typed answer", "typed");

    // The second mute finalizes the same recording. Retrying a recording must
    // not rebind it to the question that arrived in between.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "My first answer",
      source: "voice",
      expectedUnitId: "unit-1",
    });
  });

  it("keeps a retained recording on its unit when a flush retries after the unit advanced", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.flushSpoken()).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    await h.adapter.commitTurn("Typed answer", "typed");

    // A flush retry finalizes the retained recording, which still answers
    // unit-1; the flush does not release capture.
    await h.adapter.flushSpoken();
    expect(h.calls.stop).toBe(0);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "My first answer",
      source: "voice",
      expectedUnitId: "unit-1",
    });
  });

  it("posts a recording recovered by a later mute under the unit of the first mute", async () => {
    const firstUpload = deferred();
    const secondUpload = deferred();
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
      finalizeWaits: [firstUpload.promise, secondUpload.promise],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);

    // The first mute starts uploading the unit-1 recording and is still pending
    // when a typed answer advances the conversation to unit-2.
    const flush = h.adapter.flushSpoken().catch((cause) => cause);
    await h.adapter.commitTurn("Typed answer", "typed");
    expect(h.calls.submit[0]).toMatchObject({ expectedUnitId: "unit-1" });

    // A second mute arrives while that upload is still pending. It retries the
    // same recording, which still answers unit-1.
    const mute = h.adapter.setMic(false);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The first upload fails. The transport retries that recording for the
    // second call, and the retry must not rebind it to unit-2.
    firstUpload.resolve();
    await flush;
    secondUpload.resolve();
    await mute;

    const recovered = h.calls.submit.find(
      (call) => call.text === "My first answer",
    );
    expect(recovered?.expectedUnitId).toBe("unit-1");

    // The recording was consumed by that post; a later flush has no text left.
    const submits = h.calls.submit.length;
    await h.adapter.flushSpoken();
    expect(h.calls.submit).toHaveLength(submits);
  });

  it("binds a recovered recording to the unit it was spoken for", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
      submitTextFailures: { "My first answer": 1 },
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);

    // Batch ASR refuses the upload while the candidate was answering unit-1.
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    expect(h.calls.submit).toHaveLength(0);

    // A typed answer now advances the conversation to unit-2.
    await h.adapter.commitTurn("Typed answer", "typed");
    expect(h.calls.submit[0]).toMatchObject({ expectedUnitId: "unit-1" });

    // Turning the microphone back on recovers the unit-1 recording. Its first
    // submission must name unit-1 (the server then rejects a stale answer
    // instead of attaching it to unit-2), not the question now on screen.
    await expect(h.adapter.setMic(true)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit[1]).toMatchObject({
      text: "My first answer",
      source: "voice",
      expectedUnitId: "unit-1",
    });
    expect(h.calls.submit[1]?.idempotencyKey).not.toBe(
      h.calls.submit[0]?.idempotencyKey,
    );

    // The failed recovered answer is retried with that same key and unit.
    await h.adapter.setMic(false);
    expect(h.calls.submit[2]).toMatchObject({
      text: "My first answer",
      source: "voice",
      idempotencyKey: h.calls.submit[1]?.idempotencyKey,
      expectedUnitId: "unit-1",
    });
  });

  it("resumes an owed voice answer when the microphone is switched back on", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      finalizeQueue: [{ text: "First answer", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    // The upload consumed the transcript; only the submission is owed now.
    expect(h.calls.submit).toHaveLength(1);
    const key = h.calls.submit[0]?.idempotencyKey;

    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "First answer",
      source: "voice",
      idempotencyKey: key,
      expectedUnitId: "unit-1",
    });
    // The owed answer was resent before the new capture opened.
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("does not open a new capture until the owed answer is resent", async () => {
    const h = harness({
      finalizeQueue: [{ text: "First answer", itemId: "asr-1" }],
      submitFailures: 2,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    const key = h.calls.submit[0]?.idempotencyKey;

    // The restart's resend fails again: the answer stays owed, no capture is
    // opened, and the microphone stays off so a later failed answer cannot
    // replace the pending words.
    await expect(h.adapter.setMic(true)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]?.idempotencyKey).toBe(key);
    expect(h.calls.startCapture).toBe(1);
    expect(h.handlers()?.isRelayActive()).toBe(false);

    // The next restart resends the same answer and only then opens capture.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.submit[2]).toMatchObject({
      text: "First answer",
      idempotencyKey: key,
    });
    expect(h.calls.startCapture).toBe(2);
  });

  it("skips a queued retry whose voice answer already succeeded", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Hello there", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(ComposedAdapterError);
    expect(h.calls.submit).toHaveLength(1);

    // A flush and a mute queued together both target the same owed answer.
    await Promise.all([h.adapter.flushSpoken(), h.adapter.setMic(false)]);

    // The first retry succeeds; the second must see that the record is gone and
    // skip, not post the same words under a fresh key as a second answer.
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit.map((call) => call.idempotencyKey)).toEqual([
      "id-1",
      "id-1",
    ]);
    expect(
      h.events.filter((event) => event.type === "turnCommitted"),
    ).toHaveLength(1);
  });

  it("does not let a typed success erase a failed voice answer", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Spoken answer", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(ComposedAdapterError);
    expect(h.calls.submit).toHaveLength(1);
    const voiceKey = h.calls.submit[0]?.idempotencyKey;

    // The typed answer succeeds while the spoken one is still owed.
    await h.adapter.commitTurn("Typed answer", "typed");
    expect(h.calls.submit.map((call) => call.text)).toEqual([
      "Spoken answer",
      "Typed answer",
    ]);

    // The typed success cleared only its own identity; the next mute still
    // resends the spoken answer with its original key.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.submit[2]).toMatchObject({
      text: "Spoken answer",
      source: "voice",
      idempotencyKey: voiceKey,
    });
  });

  it("resends an owed voice answer bound to the unit it failed on", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    // The voice answer failed against the first question.
    expect(h.calls.submit[0]).toMatchObject({
      text: "My first answer",
      expectedUnitId: "unit-1",
    });
    const voiceKey = h.calls.submit[0]?.idempotencyKey;

    // A typed answer succeeds and the reply moves the conversation to unit-2.
    await h.adapter.commitTurn("Typed answer", "typed");
    expect(h.calls.submit[1]).toMatchObject({
      text: "Typed answer",
      expectedUnitId: "unit-1",
    });

    // The retained voice answer must still name unit-1: rebinding it to the
    // question now on screen would attach the old words to the wrong unit.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.submit[2]).toMatchObject({
      text: "My first answer",
      source: "voice",
      idempotencyKey: voiceKey,
      expectedUnitId: "unit-1",
    });
  });

  it("discards a stale owed answer so the microphone can restart", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      submitErrors: [
        new ComposedTransportError(
          "provider_rejected",
          "The provider rejected that turn.",
          true,
        ),
        undefined,
        new ComposedTransportError(
          "stale_answer",
          "The conversation has moved on.",
          false,
        ),
      ],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);

    // The voice answer is uploaded but its submission fails transiently, so it
    // stays owed with its original key and unit.
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit[0]).toMatchObject({
      text: "My first answer",
      expectedUnitId: "unit-1",
    });

    // A typed answer advances the conversation; the owed answer is now stale.
    await h.adapter.commitTurn("Typed answer", "typed");
    expect(h.calls.submit[1]).toMatchObject({ expectedUnitId: "unit-1" });

    // Restarting the microphone resends it, and the server rejects it with the
    // stale_answer code. The adapter must drop it and open capture anyway.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.submit[2]).toMatchObject({
      text: "My first answer",
      expectedUnitId: "unit-1",
    });
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);
    expect(
      h.events
        .filter(
          (event): event is Extract<ConversationEvent, { type: "error" }> =>
            event.type === "error",
        )
        .map((event) => event.error),
    ).toContainEqual({
      code: "stale_answer",
      message: "The conversation has moved on.",
      retryable: false,
    });

    // The discarded answer is not resent on a later restart.
    await h.adapter.setMic(false);
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.startCapture).toBe(3);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("does not treat invalid_state as a stale answer", async () => {
    const h = harness({
      finalizeQueue: [{ text: "First answer", itemId: "asr-1" }],
      submitErrors: [
        new ComposedTransportError(
          "invalid_state",
          "The conversation has moved on.",
          true,
        ),
        new ComposedTransportError(
          "invalid_state",
          "The conversation has moved on.",
          true,
        ),
      ],
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );

    // Without the stale_answer code the answer stays owed: the restart resends
    // the same key and unit and keeps the microphone off rather than guessing
    // that the server moved on.
    await expect(h.adapter.setMic(true)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit.map((call) => call.idempotencyKey)).toEqual([
      "id-1",
      "id-1",
    ]);
    expect(h.calls.startCapture).toBe(1);
  });

  it("does not keep a stale answer from the mute itself", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      submitErrors: [
        new ComposedTransportError(
          "stale_answer",
          "The conversation has moved on.",
          false,
        ),
      ],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    expect(h.calls.submit).toHaveLength(1);

    // A stale answer is discarded, not owed, so the restart does not resend it
    // and opens capture immediately.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("does not carry caption suppression into the next capture session", async () => {
    const h = harness({ finalizeQueue: [{ text: "Yes" }] });
    await h.adapter.setMic(true);
    await h.adapter.flushSpoken();

    await h.adapter.setMic(false);
    await h.adapter.setMic(true);
    h.handlers()?.onCaption({ text: "Yes", final: true });

    // A genuine yes in the new session must not be dropped by the previous
    // session's finalized (id-less) segment.
    expect(h.events).toContainEqual({
      type: "caption",
      speaker: "candidate",
      text: "Yes",
      final: true,
    });
  });

  it("keeps the speaking flag while overlapping interviewer speech is audible", async () => {
    const openingGate = deferred();
    const replyGate = deferred();
    const h = harness({
      opening: [{ text: "Greeting" }],
      reply: { utterances: [{ text: "Reply" }], endCall: false },
      speakWaits: [openingGate.promise, replyGate.promise],
    });
    await h.adapter.setMic(true);

    const start = h.adapter.start({
      candidateName: "Sam",
      greeting: "Greeting",
      asksReady: false,
    });
    await h.speakStartedAt(0);
    const commit = h.adapter.commitTurn("Answer", "typed");
    await h.speakStartedAt(1);
    expect(h.handlers()?.isRelayActive()).toBe(false);

    // The greeting ends while the typed-answer reply is still audible.
    openingGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.handlers()?.isRelayActive()).toBe(false);
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
    ]);

    replyGate.resolve();
    await Promise.all([start, commit]);
    expect(h.handlers()?.isRelayActive()).toBe(true);
    expect(h.events.filter((event) => event.type === "speaking")).toEqual([
      { type: "speaking", speaking: true },
      { type: "speaking", speaking: false },
    ]);
  });
});

describe("createComposedAdapter capture failure", () => {
  it.each(["capture_failed", "mic_failed", "bridge_failed"])(
    "opens a new capture after the transport reports %s",
    async (code) => {
      const h = harness();
      await h.adapter.setMic(true);
      const dead = h.handlers();
      expect(dead).not.toBeNull();

      // The transport reports that the capture pipeline died and tears its own
      // session down. Keeping the handle would make the hook's setMic(true)
      // retry a no-op that shows the microphone as on while nothing records.
      dead?.onError(
        new ComposedTransportError(code, "The recording failed.", true),
      );
      expect(h.calls.startCapture).toBe(1);

      await h.adapter.setMic(true);
      expect(h.calls.startCapture).toBe(2);
      expect(h.handlers()).not.toBe(dead);
      expect(h.handlers()?.isRelayActive()).toBe(true);

      // The dead session cannot commit a late window or caption any more.
      dead?.onCaption({ text: "Late words", final: true });
      expect(h.events.filter((event) => event.type === "caption")).toEqual([]);
      expect(
        h.events.find(
          (event): event is Extract<ConversationEvent, { type: "error" }> =>
            event.type === "error",
        )?.error,
      ).toMatchObject({ code, retryable: true });
    },
  );

  it("keeps a healthy capture when only one window failed to transcribe", async () => {
    const h = harness();
    await h.adapter.setMic(true);
    const healthy = h.handlers();

    // The interviewer batch transport keeps the recording and retries it on
    // finalize; this error must not be mistaken for capture death.
    healthy?.onError(
      new ComposedTransportError(
        "network_error",
        "The interviewer service could not be reached.",
        true,
      ),
    );

    await h.adapter.setMic(true);
    expect(h.calls.startCapture).toBe(1);
    expect(h.handlers()).toBe(healthy);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });

  it("keeps a retained recording when a capture failure is reported", async () => {
    const h = harness({
      finalizeQueue: [{ text: "I said this", itemId: "asr-1" }],
      finalizeFailures: 1,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });

    // The retained recording is the only copy of the answer: a failure report
    // must not release it, and the next enable must settle it before restarting.
    h.handlers()?.onError(
      new ComposedTransportError("mic_failed", "The recording failed.", true),
    );

    await h.adapter.setMic(true);
    expect(h.calls.finalize).toBe(2);
    expect(h.calls.submit).toHaveLength(1);
    expect(h.calls.submit[0]).toMatchObject({
      text: "I said this",
      source: "voice",
    });
    expect(h.calls.startCapture).toBe(2);
  });

  it("keeps an owed answer when a capture failure drops the dead handle", async () => {
    const h = harness({
      finalizeQueue: [{ text: "Owed answer", itemId: "asr-1" }],
      submitFailures: 1,
    });
    await h.adapter.setMic(true);

    // The flush consumed the transcript but its submission failed: the words
    // are owed while the capture session is still held.
    await expect(h.adapter.flushSpoken()).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
    h.handlers()?.onError(
      new ComposedTransportError("capture_failed", "The recording failed.", true),
    );

    // The restart resends the owed answer with its key, then opens capture.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "Owed answer",
      idempotencyKey: h.calls.submit[0]?.idempotencyKey,
    });
    expect(h.calls.startCapture).toBe(2);
  });

  it("keeps a retained recording's unit when an older answer is rejected as stale", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      finalizeQueue: [{ text: "My spoken answer", itemId: "asr-1" }],
      finalizeFailures: 1,
      submitErrors: [
        new ComposedTransportError(
          "stale_answer",
          "The conversation has moved on.",
          false,
        ),
      ],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);

    // The mute is refused, so the recording is retained and its unit is pinned.
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });

    // An older voice answer is rejected as stale while that recording waits.
    // The rejection belongs to another answer, so it must not release the pin.
    await expect(
      h.adapter.commitTurn("Caption words", "voice"),
    ).rejects.toMatchObject({ info: { code: "stale_answer" } });

    // The recording still answers unit-1; posting it without a unit (or against
    // the question now on screen) would store it against the wrong question.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(2);
    expect(h.calls.submit[1]).toMatchObject({
      text: "My spoken answer",
      source: "voice",
      expectedUnitId: "unit-1",
    });
    expect(h.calls.startCapture).toBe(2);
  });

  it("opens capture in the same enable after a recovered recording is rejected as stale", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
      submitErrors: [
        undefined,
        new ComposedTransportError(
          "stale_answer",
          "The conversation has moved on.",
          false,
        ),
      ],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);

    // ASR refused the upload while the candidate answered unit-1.
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    // A typed answer advances the conversation to unit-2.
    await h.adapter.commitTurn("Typed answer", "typed");

    // Recovering the unit-1 recording is rejected as stale. The rejection is
    // definitive and already reported, so this same enable must still open
    // capture instead of stopping one step short of it.
    await h.adapter.setMic(true);
    expect(h.calls.submit[1]).toMatchObject({
      text: "My first answer",
      expectedUnitId: "unit-1",
    });
    expect(
      h.events
        .filter(
          (event): event is Extract<ConversationEvent, { type: "error" }> =>
            event.type === "error",
        )
        .map((event) => event.error),
    ).toContainEqual({
      code: "stale_answer",
      message: "The conversation has moved on.",
      retryable: false,
    });
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);

    // The dropped answer is not resent.
    await h.adapter.setMic(false);
    expect(h.calls.submit).toHaveLength(2);
  });

  it("keeps a transient recovery failure retryable on the same key and unit", async () => {
    const h = harness({
      opening: [{ text: "First question?", itemId: "m1", unitId: "unit-1" }],
      reply: {
        utterances: [
          { text: "Second question?", itemId: "m2", unitId: "unit-2" },
        ],
        endCall: false,
      },
      finalizeQueue: [{ text: "My first answer", itemId: "asr-1" }],
      finalizeFailures: 1,
      submitErrors: [
        undefined,
        new ComposedTransportError(
          "provider_rejected",
          "The provider rejected that turn.",
          true,
        ),
      ],
    });
    await h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.setMic(true);
    await expect(h.adapter.setMic(false)).rejects.toMatchObject({
      info: { code: "asr_refused" },
    });
    await h.adapter.commitTurn("Typed answer", "typed");

    // A transient refusal is not definitive: the enable rejects so Retry keeps
    // the gesture, and capture stays closed.
    await expect(h.adapter.setMic(true)).rejects.toMatchObject({
      info: { code: "provider_rejected" },
    });
    expect(h.calls.startCapture).toBe(1);

    // Retry resends the same answer with its original key and unit, then opens
    // capture.
    await h.adapter.setMic(true);
    expect(h.calls.submit).toHaveLength(3);
    expect(h.calls.submit[2]).toMatchObject({
      text: "My first answer",
      source: "voice",
      idempotencyKey: h.calls.submit[1]?.idempotencyKey,
      expectedUnitId: "unit-1",
    });
    expect(h.calls.startCapture).toBe(2);
    expect(h.handlers()?.isRelayActive()).toBe(true);
  });
});

describe("createComposedAdapter lifecycle", () => {
  it("lets a planner-like transport speak the closing exactly once", async () => {
    const h = harness({ speakClosing: true });
    await h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false });

    await h.adapter.finish("Thank you for your time.");
    await h.adapter.finish("Thank you for your time.");

    expect(h.calls.speakClosing).toEqual(["Thank you for your time."]);
    expect(h.calls.speak).not.toContain("Thank you for your time.");
    expect(types(h.events).at(-1)).toBe("done");
    expect(h.calls.dispose).toBe(1);
  });

  it("ends without speaking or erroring on a server-owned interviewer transport", async () => {
    const h = harness();
    await h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false });

    await h.adapter.finish("Thank you for your time.");

    expect(h.calls.speakClosing).toEqual([]);
    expect(h.calls.speak).not.toContain("Thank you for your time.");
    expect(h.events.filter((event) => event.type === "error")).toEqual([]);
    expect(types(h.events).at(-1)).toBe("done");
    expect(h.calls.dispose).toBe(1);
  });

  it("dispose is idempotent and releases capture, transport and listeners", async () => {
    const h = harness();
    await h.adapter.start({ candidateName: "Sam", greeting: "Hi", asksReady: false });
    await h.adapter.setMic(true);

    await Promise.all([h.adapter.dispose(), h.adapter.dispose()]);
    await h.adapter.dispose();

    expect(h.calls.stop).toBe(1);
    expect(h.calls.dispose).toBe(1);
    await expect(h.adapter.commitTurn("Hello", "typed")).rejects.toBeInstanceOf(
      ComposedAdapterError,
    );
  });

  it("does not emit a disposed error event after teardown", async () => {
    const h = harness();
    await h.adapter.dispose();
    await expect(h.adapter.start({ candidateName: null, greeting: "Hi", asksReady: false })).rejects.toMatchObject({
      info: { code: "disposed", retryable: false },
    });
    expect(h.events.filter((event) => event.type === "error")).toEqual([]);
  });

  it("cancels queued submissions when the adapter is disposed", async () => {
    const gate = deferred();
    const h = harness({ submitWaits: [gate.promise] });
    const first = h.adapter.commitTurn("First", "typed");
    await h.submitStarted.promise;
    const second = h.adapter.commitTurn("Second", "typed");
    await h.adapter.dispose();

    gate.resolve();
    await first;
    // The queued answer must not reach the transport after teardown.
    await expect(second).rejects.toMatchObject({ info: { code: "disposed" } });
    expect(h.calls.submit.map((call) => call.text)).toEqual(["First"]);
  });

  it("does not open a conversation when the queued start runs after disposal", async () => {
    const h = harness();
    await h.adapter.setMic(true);

    const start = h.adapter.start({
      candidateName: "Sam",
      greeting: "Hi",
      asksReady: false,
    });
    await h.adapter.dispose();

    await expect(start).rejects.toMatchObject({ info: { code: "disposed" } });
    expect(h.calls.open).toHaveLength(0);
  });
});

describe("pure helpers", () => {
  it("reuses a pending identity only for the same answer and source", () => {
    const pending = { text: "Yes", source: "voice" as const, id: "key-1" };
    expect(nextCommitIdentity(pending, "Yes", "voice", () => "new")).toEqual(pending);
    expect(nextCommitIdentity(pending, "Yes", "typed", () => "new")).toEqual({
      text: "Yes",
      source: "typed",
      id: "new",
    });
    expect(nextCommitIdentity(pending, "No", "voice", () => "new")).toEqual({
      text: "No",
      source: "voice",
      id: "new",
    });
    // A new submission binds the unit on screen; a reused identity keeps the
    // unit it was created against, even when a later unit is passed in.
    expect(nextCommitIdentity(null, "Yes", "voice", () => "new", "unit-2")).toEqual({
      text: "Yes",
      source: "voice",
      id: "new",
      expectedUnitId: "unit-2",
    });
    expect(
      nextCommitIdentity(pending, "Yes", "voice", () => "new", "unit-2"),
    ).toBe(pending);
  });

  it("flushes only non-blank transcripts", () => {
    expect(flushableText(null)).toBeNull();
    expect(flushableText({ text: "   " })).toBeNull();
    expect(flushableText({ text: "  keep me " })).toBe("keep me");
  });

  it("never leaks an unknown error message", () => {
    const fallback = { code: "turn_failed", message: "That answer could not be sent.", retryable: true };
    expect(mapComposedError(new Error("https://x.test/?token=secret"), fallback)).toEqual(
      fallback,
    );
    expect(
      mapComposedError(
        new ComposedTransportError("Bad Code!", "line\nbreak", false),
        fallback,
      ),
    ).toEqual({
      code: "turn_failed",
      message: "line break",
      retryable: false,
    });
    expect(
      mapComposedError(
        new ComposedTransportError(
          "bad_url",
          "Request failed at https://x.test/call?token=secret",
          true,
        ),
        fallback,
      ),
    ).toEqual({
      code: "bad_url",
      message: "Request failed at [url]",
      retryable: true,
    });
  });
});
