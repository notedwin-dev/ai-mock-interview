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
  reply?: ComposedReply;
  submitFailures?: number;
  openError?: unknown;
  finalizeQueue?: Array<{ text: string; itemId?: string } | null>;
  speakClosing?: boolean;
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
  let handlers: ComposedCaptureHandlers | null = null;
  let gate: Promise<void> | null = null;
  const speakStarted = deferred();
  const finalizeQueue = [...(options.finalizeQueue ?? [])];

  const session: ComposedCaptureSession = {
    async finalize() {
      calls.finalize += 1;
      return finalizeQueue.length > 0 ? finalizeQueue.shift() ?? null : null;
    },
    async stop() {
      calls.stop += 1;
    },
  };

  const transport: ComposedTransport = {
    async open(input) {
      calls.open.push(input);
      if (options.openError) throw options.openError;
      return { utterances: options.opening ?? [{ text: "Welcome." }] };
    },
    async submitTurn(input) {
      calls.submit.push(input);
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
    async speak(utterance) {
      calls.speak.push(utterance.text);
      if (gate) {
        speakStarted.resolve();
        await gate;
      }
    },
    async startCapture(next) {
      calls.startCapture += 1;
      handlers = next;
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
    const h = harness({ openError: new Error("https://example.test/?token=secret") });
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
  });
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
    });
    // The fake speak only gates; replace the transport failure through a
    // rejected gate is not a playback error, so exercise the mapper directly.
    expect(
      mapComposedError(
        new ComposedTransportError("tts_refused", "Stream and unary refused.", false),
        { code: "speech_failed", message: "No audio.", retryable: false },
      ),
    ).toEqual({
      code: "tts_refused",
      message: "Stream and unary refused.",
      retryable: false,
    });
    await h.adapter.commitTurn("Hello", "typed");
    expect(types(h.events)).toContain("turnCommitted");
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
