import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ComposedTransportError,
  type ComposedCaptureHandlers,
  type ComposedCaptureSession,
} from "../adapters/composed";
import {
  createInterviewerComposedTransport,
  type InterviewerEventSource,
  type InterviewerTranscriptMessage,
} from "./interviewer-composed";

function transcriptMessage(
  sequenceNumber: number,
  messageKind: string,
  contentText: string,
  speakerType = "interviewer",
): InterviewerTranscriptMessage {
  return {
    sequenceNumber,
    speakerType,
    messageKind,
    contentText,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function pcmResponse(): Response {
  return new Response(new Uint8Array([0, 0, 1, 0]), {
    status: 200,
    headers: { "Content-Type": "audio/L16; rate=24000; channels=1" },
  });
}

class FakeEventSource {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  closed = false;

  constructor(readonly url: string) {}

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const set = this.listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emitMessage(data: unknown): void {
    this.dispatch("message", { data: JSON.stringify(data) } as unknown as Event);
  }

  emitError(): void {
    this.dispatch("error", {} as Event);
  }

  private dispatch(type: string, event: Event): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }
}

/** First bytes of every fake recording; a real webm header is not this short. */
const FAKE_WEBM_HEADER = "WEBM-H";

/** ASCII bytes so a test can read an upload back as text. */
function asciiBytes(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([...text].map((char) => char.charCodeAt(0)));
}

function asciiOf(base64: string): string {
  const binary = atob(base64);
  let text = "";
  for (let index = 0; index < binary.length; index += 1) {
    text += String.fromCharCode(binary.charCodeAt(index));
  }
  return text;
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  /**
   * Whether `start(timeslice)` models the periodic flush. Tests that need a
   * deterministic flush order drive `flush()` themselves.
   */
  static autoFlush = true;
  /**
   * When set, `stop()` marks the recorder inactive and remembers the stop
   * event instead of delivering it. Tests drive `deliverStop()` to model the
   * gap between `stop()` returning and the browser's `dataavailable`/`stop`
   * pair arriving, which is exactly when mute can race the closing flush.
   */
  static deferStop = false;
  /** When it matches a recorder's serial, that recorder's `start()` throws. */
  static failStartForSerial: number | null = null;
  /** When it matches a recorder's serial, its constructor throws. */
  static failConstructorForSerial: number | null = null;
  /**
   * 1-based identity of this recorder. Its first flush carries
   * `WEBM-H<serial>`, so an upload can prove it is one complete recording and
   * not two recorders' streams concatenated.
   */
  readonly serial: number;
  private flushes = 0;
  mimeType = "audio/webm";
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  private sliceTimer: ReturnType<typeof setInterval> | null = null;
  private pendingStop: (() => void) | null = null;
  start = vi.fn((timeslice?: number) => {
    if (FakeMediaRecorder.failStartForSerial === this.serial) {
      throw new Error(`recorder ${this.serial} refused to start`);
    }
    this.state = "recording";
    // A real MediaRecorder with a timeslice flushes a chunk every slice while
    // it keeps recording. Modelling that is what lets an eligibility test show
    // that audio arriving before mute is seen, instead of only the final chunk
    // delivered after `stop()`.
    if (FakeMediaRecorder.autoFlush && timeslice !== undefined && timeslice > 0) {
      this.sliceTimer = setInterval(() => {
        if (this.state !== "recording") return;
        this.emit(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }));
      }, timeslice);
    }
  });
  stop = vi.fn(() => {
    if (this.state === "inactive") return;
    if (this.sliceTimer) {
      clearInterval(this.sliceTimer);
      this.sliceTimer = null;
    }
    this.state = "inactive";
    const deliver = () => {
      this.emit(
        new Blob([asciiBytes("CLOSING|")], { type: "audio/webm" }),
      );
      this.onstop?.();
    };
    if (FakeMediaRecorder.deferStop) {
      this.pendingStop = deliver;
      return;
    }
    deliver();
  });

  /** Deliver a stop event whose `stop()` call was deferred. */
  deliverStop(): void {
    const deliver = this.pendingStop;
    this.pendingStop = null;
    deliver?.();
  }

  constructor(readonly stream: unknown) {
    this.serial = FakeMediaRecorder.instances.length + 1;
    FakeMediaRecorder.instances.push(this);
    if (FakeMediaRecorder.failConstructorForSerial === this.serial) {
      throw new Error(`recorder ${this.serial} could not be constructed`);
    }
  }

  emit(data: Blob): void {
    this.ondataavailable?.({ data });
  }

  /**
   * Deliver one flush from this recorder's own stream. The first flush carries
   * this recorder's header, exactly as a real MediaRecorder emits the container
   * header once, before audio. `heard` names what the microphone picked up, so
   * an upload's bytes can show that playback never reached `/transcribe`.
   */
  flush(heard: "candidate" | "interviewer"): void {
    this.flushes += 1;
    const header =
      this.flushes === 1 ? `${FAKE_WEBM_HEADER}${this.serial}|` : "";
    this.emit(
      new Blob(
        [asciiBytes(`${header}${heard}#${this.serial}.${this.flushes}|`)],
        { type: "audio/webm" },
      ),
    );
  }
}

interface FetchCall {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
  signalAbortedAtRequest: boolean;
}

interface Track {
  stop: ReturnType<typeof vi.fn>;
}

interface HarnessOptions {
  openingBody?: unknown;
  /** Microphone chosen upstream; must reach getUserMedia unchanged. */
  micDeviceId?: string;
  openingFailure?: { status: number; message: string };
  turnOutcomes?: Array<{ status?: number; body: unknown }>;
  historyBody?: unknown;
  historyFailure?: { status: number; message: string };
  playGate?: Promise<void>;
  /** Make the player report its start twice, to pin the transport's guard. */
  doubleStart?: boolean;
  asrMode?: "stream" | "batch";
  deleteTranscript?: string;
  deleteHangs?: boolean;
  deleteEmitsError?: boolean;
  finalizeTimeoutMs?: number;
  transcribeTimeoutMs?: number;
  /** Number of initial `startRelay` calls that throw during setup. */
  relayStartFailures?: number;
  /** Per-call POST `/asr/stream` responder; defaults to accepting the window. */
  pcmUpload?: (call: {
    index: number;
    signal: AbortSignal | null | undefined;
  }) => Promise<Response> | Response;
  /** Per-call `/transcribe` responder; defaults to one trailing sentence. */
  transcribe?: (call: {
    index: number;
    signal: AbortSignal | null | undefined;
  }) => Promise<Response> | Response;
}

function createHarness(options: HarnessOptions = {}) {
  const calls: FetchCall[] = [];
  const sources: FakeEventSource[] = [];
  const tracks: Track[] = [];
  const micConstraints: MediaStreamConstraints[] = [];
  let relay: {
    onPcm: (base64: string) => void;
    isActive: () => boolean;
    stop: ReturnType<typeof vi.fn>;
  } | null = null;
  let relayStartCalls = 0;
  let item = 0;

  const openingBody = options.openingBody ?? {
    messages: [
      transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
    ],
    deferredInterviewerSequenceNumber: 1,
  };
  const turnOutcomes = [...(options.turnOutcomes ?? [])];

  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    calls.push({
      url,
      method,
      body,
      signalAbortedAtRequest: init?.signal?.aborted ?? false,
    });

    if (url.endsWith("/opening")) {
      if (options.openingFailure) {
        return json({ message: options.openingFailure.message }, options.openingFailure.status);
      }
      return json(openingBody);
    }

    if (url.endsWith("/turns")) {
      if (method === "GET") {
        if (options.historyFailure) {
          return json(
            { message: options.historyFailure.message },
            options.historyFailure.status,
          );
        }
        return json(options.historyBody ?? { messages: [] });
      }
      const outcome = turnOutcomes.shift();
      if (!outcome) return json({ messages: [], endCall: false });
      return json(outcome.body, outcome.status ?? 200);
    }

    if (url.endsWith("/transcribe")) {
      const index = calls.filter((call) => call.url.endsWith("/transcribe")).length - 1;
      if (options.transcribe) {
        return await options.transcribe({ index, signal: init?.signal });
      }
      return json({ text: "Trailing words." });
    }

    if (url.endsWith("/asr/config")) {
      return json({ mode: options.asrMode ?? "stream", providerName: "fake" });
    }

    if (url.includes("/asr/stream")) {
      if (method === "PUT") return new Response(null, { status: 204 });
      if (method === "DELETE") {
        const source = sources[sources.length - 1];
        if (options.deleteTranscript) {
          source?.emitMessage({ type: "transcript", text: options.deleteTranscript });
        }
        if (options.deleteHangs) {
          return await new Promise<Response>((_resolve, reject) => {
            const requestSignal = init?.signal;
            const fail = () =>
              reject(new DOMException("The request was aborted.", "AbortError"));
            if (!requestSignal) return;
            if (requestSignal.aborted) {
              fail();
              return;
            }
            requestSignal.addEventListener("abort", fail, { once: true });
          });
        }
        if (options.deleteEmitsError !== false) {
          queueMicrotask(() => source?.emitError());
        }
        return json({ ok: true });
      }
      if (options.pcmUpload) {
        const index =
          calls.filter(
            (call) => call.method === "POST" && call.url.includes("/asr/stream"),
          ).length - 1;
        return await options.pcmUpload({ index, signal: init?.signal });
      }
      return json({ ok: true });
    }

    if (url.endsWith("/tts/stream")) return pcmResponse();

    return json({ error: { code: "not_found" } }, 404);
  }) as typeof fetch;

  const transport = createInterviewerComposedTransport({
    token: "token with space",
    micDeviceId: options.micDeviceId,
    fetchImpl,
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source as unknown as InterviewerEventSource;
    },
    getUserMedia: async (constraints) => {
      micConstraints.push(constraints);
      const track: Track = { stop: vi.fn() };
      tracks.push(track);
      return {
        getTracks: () => [track],
      } as unknown as MediaStream;
    },
    startRelay: (_stream, onPcm, relayOptions) => {
      relayStartCalls += 1;
      if (relayStartCalls <= (options.relayStartFailures ?? 0)) {
        throw new Error("relay failed to start");
      }
      const stop = vi.fn();
      relay = {
        onPcm,
        isActive: () => relayOptions.isActive?.() ?? true,
        stop,
      };
      return stop;
    },
    playPcm: async (body, playback) => {
      const reader = body.getReader();
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
      playback.onStart();
      if (options.doubleStart) playback.onStart();
      if (options.playGate) await options.playGate;
    },
    playAudioBase64: async (_base64, _mimeType, playback) => {
      playback.onStart();
    },
    createItemId: () => `item-${(item += 1)}`,
    ...(options.finalizeTimeoutMs !== undefined
      ? { finalizeTimeoutMs: options.finalizeTimeoutMs }
      : {}),
    ...(options.transcribeTimeoutMs !== undefined
      ? { transcribeTimeoutMs: options.transcribeTimeoutMs }
      : {}),
  });

  const signal = new AbortController().signal;

  async function openCapture(
    handlers: Partial<ComposedCaptureHandlers> = {},
    sourceIndex = 0,
    streamId = `stream-${sourceIndex + 1}`,
  ): Promise<{ session: ComposedCaptureSession; source: FakeEventSource }> {
    const capture = transport.startCapture(
      {
        isRelayActive: handlers.isRelayActive ?? (() => true),
        onCaption: handlers.onCaption ?? (() => undefined),
        onError: handlers.onError ?? (() => undefined),
      },
      { signal },
    );
    await vi.waitFor(() => expect(sources).toHaveLength(sourceIndex + 1));
    const source = sources[sourceIndex]!;
    source.emitMessage({ type: "ready", streamId });
    const session = await capture;
    return { session, source };
  }

  async function openBatchCapture(
    handlers: Partial<ComposedCaptureHandlers> = {},
  ): Promise<ComposedCaptureSession> {
    return transport.startCapture(
      {
        isRelayActive: handlers.isRelayActive ?? (() => true),
        onCaption: handlers.onCaption ?? (() => undefined),
        onError: handlers.onError ?? (() => undefined),
      },
      { signal },
    );
  }

  return {
    transport,
    calls,
    sources,
    tracks,
    micConstraints,
    signal,
    openCapture,
    openBatchCapture,
    getRelay: () => relay,
  };
}

afterEach(() => {
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.autoFlush = true;
  FakeMediaRecorder.deferStop = false;
  FakeMediaRecorder.failStartForSerial = null;
  FakeMediaRecorder.failConstructorForSerial = null;
  vi.unstubAllGlobals();
});

/** Decoded audio posted to `/transcribe`, in request order. */
function transcribeBodies(
  harness: ReturnType<typeof createHarness>,
): { audio: string; mimeType: string }[] {
  return harness.calls
    .filter((call) => call.method === "POST" && call.url.endsWith("/transcribe"))
    .map((call) => ({
      audio: asciiOf(String(call.body?.audioBase64 ?? "")),
      mimeType: String(call.body?.mimeType ?? ""),
    }));
}

function isClosingPropertyPresent(transport: object): boolean {
  return "speakClosing" in transport;
}

describe("createInterviewerComposedTransport", () => {
  it("posts the opening once and speaks only the returned question", async () => {
    const harness = createHarness();
    const opening = await harness.transport.open(
      { candidateName: "Sam", greeting: "Welcome.", asksReady: true },
      { signal: harness.signal },
    );

    expect(opening.utterances.map((utterance) => utterance.text)).toEqual([
      "Welcome. Tell me about yourself.",
    ]);
    expect(harness.calls.filter((call) => call.url.endsWith("/opening"))).toHaveLength(1);

    await harness.transport.speak(opening.utterances[0]!, { signal: harness.signal });

    const tts = harness.calls.filter((call) => call.url.endsWith("/tts/stream"));
    expect(tts).toHaveLength(1);
    expect(tts[0]!.body).toEqual({ sequenceNumber: 1 });
  });

  it("posts one turn per idempotency key and reuses the key on retry", async () => {
    const harness = createHarness({
      turnOutcomes: [
        { status: 500, body: { message: "temporary failure" } },
        {
          body: {
            messages: [
              transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
              transcriptMessage(2, "answer", "I built a service.", "candidate"),
              transcriptMessage(3, "follow_up", "What did you build?"),
            ],
            endCall: false,
            audioBase64: null,
            audioMimeType: null,
            deferredInterviewerSequenceNumber: 3,
          },
        },
      ],
    });
    const input = {
      text: "I built a service.",
      source: "typed" as const,
      idempotencyKey: "turn-key-1",
    };

    await expect(
      harness.transport.submitTurn(input, { signal: harness.signal }),
    ).rejects.toBeInstanceOf(ComposedTransportError);

    const reply = await harness.transport.submitTurn(input, { signal: harness.signal });

    const turns = harness.calls.filter((call) => call.url.endsWith("/turns"));
    expect(turns).toHaveLength(2);
    expect(turns.map((call) => call.body?.idempotencyKey)).toEqual([
      "turn-key-1",
      "turn-key-1",
    ]);
    expect(reply.endCall).toBe(false);
    expect(reply.utterances.map((utterance) => utterance.text)).toEqual([
      "What did you build?",
    ]);
    expect(turns[0]!.body).not.toHaveProperty("expectedUnitId");
  });

  it("restores the persisted transcript when the opening was already consumed", async () => {
    const harness = createHarness({
      openingBody: {
        messages: [
          transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
          transcriptMessage(2, "answer", "I built a service.", "candidate"),
        ],
        deferredInterviewerSequenceNumber: null,
      },
      historyBody: {
        messages: [
          {
            ...transcriptMessage(3, "follow_up", "What did you build?"),
            captionItemId: "cap-3",
            assessmentUnitId: "unit-2",
          },
          {
            ...transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
            captionItemId: "cap-1",
            assessmentUnitId: "unit-1",
          },
          {
            ...transcriptMessage(2, "answer", "I built a service.", "candidate"),
            captionItemId: "cap-2",
            assessmentUnitId: "unit-1",
          },
        ],
      },
    });

    const opening = await harness.transport.open(
      { candidateName: "Sam", greeting: "Welcome.", asksReady: true },
      { signal: harness.signal },
    );

    expect(opening.utterances).toEqual([]);
    expect(opening.history).toEqual([
      {
        speaker: "interviewer",
        text: "Welcome. Tell me about yourself.",
        itemId: "cap-1",
        unitId: "unit-1",
      },
      { speaker: "candidate", text: "I built a service.", itemId: "cap-2" },
      {
        speaker: "interviewer",
        text: "What did you build?",
        itemId: "cap-3",
        unitId: "unit-2",
      },
    ]);
    expect(
      harness.calls.filter(
        (call) => call.url.endsWith("/turns") && call.method === "POST",
      ),
    ).toHaveLength(0);
    expect(
      harness.calls.filter(
        (call) => call.url.endsWith("/turns") && call.method === "GET",
      ),
    ).toHaveLength(1);
  });

  it("rejects a reload when the persisted transcript cannot be fetched", async () => {
    const harness = createHarness({
      openingBody: {
        messages: [
          transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
        ],
        deferredInterviewerSequenceNumber: null,
      },
      historyFailure: { status: 503, message: "transcript unavailable" },
    });

    await expect(
      harness.transport.open(
        { candidateName: "Sam", greeting: "Welcome.", asksReady: true },
        { signal: harness.signal },
      ),
    ).rejects.toMatchObject({ code: "server_error", retryable: true });
  });

  it("pins the assessment unit on the answer and reports the reply unit", async () => {
    const harness = createHarness({
      openingBody: {
        messages: [
          {
            ...transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
            assessmentUnitId: "unit-1",
          },
        ],
        deferredInterviewerSequenceNumber: 1,
      },
      turnOutcomes: [
        {
          body: {
            messages: [
              {
                ...transcriptMessage(1, "primary_question", "Welcome. Tell me about yourself."),
                assessmentUnitId: "unit-1",
              },
              {
                ...transcriptMessage(2, "answer", "I built a service.", "candidate"),
                assessmentUnitId: "unit-1",
              },
              {
                ...transcriptMessage(3, "follow_up", "What did you build?"),
                assessmentUnitId: "unit-2",
              },
            ],
            endCall: false,
            deferredInterviewerSequenceNumber: 3,
          },
        },
      ],
    });

    const opening = await harness.transport.open(
      { candidateName: "Sam", greeting: "Welcome.", asksReady: true },
      { signal: harness.signal },
    );
    expect(opening.utterances[0]?.unitId).toBe("unit-1");

    const reply = await harness.transport.submitTurn(
      {
        text: "I built a service.",
        source: "typed",
        idempotencyKey: "turn-key-1",
        expectedUnitId: "unit-1",
      },
      { signal: harness.signal },
    );

    const turn = harness.calls.find(
      (call) => call.url.endsWith("/turns") && call.method === "POST",
    );
    expect(turn?.body).toMatchObject({ expectedUnitId: "unit-1" });
    expect(reply.utterances[0]?.unitId).toBe("unit-2");
  });

  it("toggles speaking control while the interviewer voice plays", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createHarness({ playGate: gate });

    const { session } = await harness.openCapture();
    const playback = harness.transport.speak(
      {
        text: "What did you build?",
        speech: { kind: "streamed", sequenceNumber: 3 },
      },
      { signal: harness.signal },
    );

    await vi.waitFor(() => {
      expect(harness.calls.filter((call) => call.method === "PUT")).toHaveLength(1);
    });
    const first = harness.calls.find((call) => call.method === "PUT");
    expect(first?.body).toMatchObject({
      streamId: "stream-1",
      speaking: true,
    });

    release();
    await playback;

    const controls = harness.calls.filter((call) => call.method === "PUT");
    expect(controls).toHaveLength(2);
    expect(controls[1]!.body).toMatchObject({
      streamId: "stream-1",
      speaking: false,
    });
    expect(harness.getRelay()?.isActive()).toBe(true);

    await session.stop();
  });

  it("forwards the audible start once through its speak option", async () => {
    const harness = createHarness({ doubleStart: true });
    const { session } = await harness.openCapture();
    const onStart = vi.fn();

    await harness.transport.speak(
      {
        text: "What did you build?",
        speech: { kind: "streamed", sequenceNumber: 3 },
      },
      { signal: harness.signal, onStart },
    );

    expect(onStart).toHaveBeenCalledTimes(1);
    const controls = harness.calls.filter((call) => call.method === "PUT");
    expect(controls).toHaveLength(2);
    expect(controls[0]!.body).toMatchObject({ speaking: true });
    expect(controls[1]!.body).toMatchObject({ speaking: false });

    await session.stop();
  });

  it("returns the trailing partial once and then reports nothing", async () => {
    const harness = createHarness();
    const { session, source } = await harness.openCapture();

    source.emitMessage({ type: "partial", text: "I led a team" });

    const finalizeSignal = new AbortController().signal;
    const first = await session.finalize({ signal: finalizeSignal });
    expect(first).toEqual({ text: "I led a team" });

    const second = await session.finalize({ signal: finalizeSignal });
    expect(second).toBeNull();

    expect(
      harness.calls.filter(
        (call) => call.method === "DELETE" && call.url.includes("/asr/stream"),
      ),
    ).toHaveLength(1);
  });

  it("does not implement a closing speaker on the server-owned surface", () => {
    const harness = createHarness();
    expect(isClosingPropertyPresent(harness.transport)).toBe(false);
  });

  it("maps and redacts route failures", async () => {
    const harness = createHarness({
      openingFailure: {
        status: 409,
        message:
          "https://internal.test/api/v1/interviews/invitations/SEKRETTOKEN12345678901234567890?token=abc",
      },
    });

    const error = await harness.transport
      .open({ candidateName: null, greeting: "", asksReady: false }, { signal: harness.signal })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ComposedTransportError);
    const transportError = error as ComposedTransportError;
    expect(transportError.code).toBe("conflict");
    expect(transportError.retryable).toBe(true);
    expect(transportError.message).not.toContain("http");
    expect(transportError.message).not.toContain("SEKRET");
    expect(transportError.message).toMatch(/^[\x20-\x7e]*$/);
  });

  it("maps a stale-answer rejection to its own non-retryable code", async () => {
    const harness = createHarness({
      turnOutcomes: [
        {
          status: 409,
          body: {
            error: {
              code: "stale_answer",
              message: "That answer no longer belongs to the current question and was not saved.",
            },
          },
        },
      ],
    });

    const error = await harness.transport
      .submitTurn(
        {
          text: "Yes",
          source: "voice",
          idempotencyKey: "voice-1",
          expectedUnitId: "unit-1",
        },
        { signal: harness.signal },
      )
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ComposedTransportError);
    const transportError = error as ComposedTransportError;
    expect(transportError.code).toBe("stale_answer");
    expect(transportError.retryable).toBe(false);
    expect(transportError.message).toBe(
      "That answer no longer belongs to the current question and was not saved.",
    );
  });

  it("keeps an invalid_state 409 as a retryable conflict", async () => {
    const harness = createHarness({
      turnOutcomes: [
        {
          status: 409,
          body: {
            error: {
              code: "invalid_state",
              message: "This interview is not accepting turns.",
            },
          },
        },
      ],
    });

    const error = await harness.transport
      .submitTurn(
        { text: "Yes", source: "voice", idempotencyKey: "voice-2" },
        { signal: harness.signal },
      )
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ComposedTransportError);
    const transportError = error as ComposedTransportError;
    expect(transportError.code).toBe("conflict");
    expect(transportError.retryable).toBe(true);
    expect(transportError.message).toBe("This interview is not accepting turns.");
  });

  it("deletes the bridge once and disposes idempotently", async () => {
    const harness = createHarness();
    const { session } = await harness.openCapture();

    await Promise.all([harness.transport.dispose(), harness.transport.dispose()]);
    await harness.transport.dispose();

    // The session's own teardown is part of dispose; calling it again is a no-op.
    await session.stop();
    await session.stop();

    expect(
      harness.calls.filter(
        (call) => call.method === "DELETE" && call.url.includes("/asr/stream"),
      ),
    ).toHaveLength(1);
    expect(harness.sources[0]!.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("returns the final transcript that arrives while the bridge drains", async () => {
    const harness = createHarness({ deleteTranscript: "I led a team." });
    const captions: Array<{ text: string; final: boolean }> = [];
    const { session, source } = await harness.openCapture({
      onCaption: (line) => captions.push({ text: line.text, final: line.final }),
    });

    source.emitMessage({ type: "partial", text: "I led" });
    const first = await session.finalize({ signal: harness.signal });

    expect(first).toEqual({ text: "I led a team." });
    expect(captions).toEqual([{ text: "I led", final: false }]);
  });

  it("returns the mute transcript when the live audio drain succeeds", async () => {
    const harness = createHarness({ deleteTranscript: "I built and shipped it." });
    const { session } = await harness.openCapture();
    harness.getRelay()!.onPcm("candidate-audio");

    const line = await session.finalize({ signal: harness.signal });

    expect(line).toEqual({ text: "I built and shipped it." });
    const uploads = harness.calls.filter(
      (call) => call.method === "POST" && call.url.includes("/asr/stream"),
    );
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.body).toEqual({
      streamId: "stream-1",
      audioBase64: "candidate-audio",
    });
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("submits the captured draft when the live drain window times out", async () => {
    // Owner decision: a drain that loses audio is never a reason to refuse the
    // answer. The uploader's own 10 s window deadline fires first; the text the
    // provider already transcribed is submitted and the server judges
    // continuity.
    const harness = createHarness({
      finalizeTimeoutMs: 60_000,
      pcmUpload: ({ signal }) =>
        new Promise<Response>((_resolve, reject) => {
          const fail = () =>
            reject(new DOMException("The request was aborted.", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        }),
    });
    const { session, source } = await harness.openCapture();
    source.emitMessage({ type: "partial", text: "I led a team" });

    // Fake timers must own the uploader's window timer too, so install them
    // before the PCM window starts.
    vi.useFakeTimers();
    try {
      harness.getRelay()!.onPcm("lost-audio");
      const finalize = session.finalize({ signal: harness.signal });
      await vi.advanceTimersByTimeAsync(10_000);
      const line = await finalize;
      expect(line).toEqual({ text: "I led a team" });
    } finally {
      vi.useRealTimers();
    }

    expect(source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("submits the captured draft when the transport drain deadline expires", async () => {
    // Same decision at the transport bound: the upload is still in flight when
    // the drain budget ends, so the rest of the answer is gone. The draft is
    // returned and capture is released; no refusal is raised.
    const harness = createHarness({
      finalizeTimeoutMs: 25,
      pcmUpload: ({ signal }) =>
        new Promise<Response>((_resolve, reject) => {
          const fail = () =>
            reject(new DOMException("The request was aborted.", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        }),
    });
    const { session, source } = await harness.openCapture();
    source.emitMessage({ type: "partial", text: "I led a team" });
    harness.getRelay()!.onPcm("stalled-audio");

    const outcome = await Promise.race([
      session.finalize({ signal: harness.signal }),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);

    expect(outcome).toEqual({ text: "I led a team" });
    expect(source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("returns null when the captured stream holds no words", async () => {
    const harness = createHarness();
    const { session, source } = await harness.openCapture();

    await expect(session.finalize({ signal: harness.signal })).resolves.toBeNull();

    expect(source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("rejects the mute transcript when the last live audio window fails to upload", async () => {
    let releasePcm: (response: Response) => void = () => undefined;
    const pcmGate = new Promise<Response>((resolve) => {
      releasePcm = resolve;
    });
    const harness = createHarness({ pcmUpload: () => pcmGate });
    const captions: string[] = [];
    const { session, source } = await harness.openCapture({
      onCaption: (line) => captions.push(line.text),
    });
    source.emitMessage({ type: "partial", text: "I built" });

    // The last window is in flight when mute starts; it is rejected instead of
    // carrying the rest of the answer to the provider.
    harness.getRelay()!.onPcm("lost-candidate-audio");
    const finalize = session.finalize({ signal: harness.signal });
    await vi.waitFor(() =>
      expect(
        harness.calls.filter(
          (call) => call.method === "POST" && call.url.includes("/asr/stream"),
        ),
      ).toHaveLength(1),
    );
    releasePcm(json({ ok: false }, 500));

    const failure = await finalize.catch((cause: unknown) => cause);

    // The provider heard only "I built". Returning it would submit a truncated
    // answer, so capture is released and the candidate is told to record again.
    expect(failure).toMatchObject({
      code: "capture_failed",
      retryable: true,
      message:
        "Live audio could not be sent, so the microphone was turned off. Turn it on again to continue.",
    });
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
    expect(harness.sources[0]!.closed).toBe(true);
    expect(captions).toEqual(["I built"]);
    // The missing audio cannot be retried, so a later finalize reports nothing.
    await expect(session.finalize({ signal: harness.signal })).resolves.toBeNull();
  });

  it("settles a finalize waiting for the bridge close when disposed", async () => {
    const harness = createHarness({
      deleteEmitsError: false,
      finalizeTimeoutMs: 60_000,
    });
    const { session, source } = await harness.openCapture();
    const finalize = session.finalize({ signal: harness.signal });
    await vi.waitFor(() =>
      expect(
        harness.calls.filter((call) => call.method === "DELETE"),
      ).toHaveLength(1),
    );

    await harness.transport.dispose();

    await expect(finalize).resolves.toBeNull();
    expect(source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("bounds the bridge DELETE and still releases the microphone", async () => {
    const harness = createHarness({ deleteHangs: true, finalizeTimeoutMs: 25 });
    const { session, source } = await harness.openCapture();

    const outcome = await Promise.race([
      session.finalize({ signal: harness.signal }),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ]);

    expect(outcome).toBeNull();
    expect(source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps the batch upload signal alive after capture startup", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;

    recorder.emit(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));
    recorder.stop();

    await vi.waitFor(() =>
      expect(
        harness.calls.filter((call) => call.url.endsWith("/transcribe")),
      ).toHaveLength(1),
    );
    const upload = harness.calls.find((call) => call.url.endsWith("/transcribe"));
    expect(upload?.signalAbortedAtRequest).toBe(false);

    await session.stop();
  });

  it("keeps a window that was eligible while recording when the gate closes before finalize", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    let active = true;
    const session = await harness.openBatchCapture({ isRelayActive: () => active });
    const recorder = FakeMediaRecorder.instances[0]!;

    // The candidate speaks while the gate is open, then mutes just before
    // finalize (the adapter closes the gate before flushing the tail).
    recorder.emit(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));
    active = false;

    const line = await session.finalize({ signal: harness.signal });

    expect(line).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(1);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("uploads only the recording opened after playback, never the playback it heard", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    let active = false; // the interviewer holds the floor when capture starts
    const session = await harness.openBatchCapture({
      isRelayActive: () => active,
    });

    const probe = FakeMediaRecorder.instances[0]!;
    // Let the 0 ms reading run: it sees the interviewer holding the floor and
    // turns the startup recorder into a probe.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The gate is closed, so this is playback the microphone picked up. Those
    // bytes must never reach /transcribe.
    probe.flush("interviewer");
    probe.flush("interviewer");

    // Playback ends. The flush that observes it ends the probe: its audio is
    // discarded, and a fresh recording starts at the open reading.
    active = true;
    probe.flush("candidate");
    const recording = FakeMediaRecorder.instances.at(-1)!;
    recording.flush("candidate");
    active = false;

    const line = await session.finalize({ signal: harness.signal });

    const uploads = transcribeBodies(harness);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.mimeType).toBe("audio/webm");
    const audio = uploads[0]!.audio;
    // One self-describing recording: the header that opened it, then only the
    // candidate's flushes from that recorder.
    expect(audio.startsWith("WEBM-H2|")).toBe(true);
    expect(audio).toContain("candidate#2.1");
    expect(audio).not.toContain("WEBM-H1|");
    expect(audio).not.toContain("interviewer");
    expect(audio).not.toContain("candidate#1.");
    expect(line?.text).toBe("Trailing words.");
  });

  it("keeps the words spoken before playback in their own recording", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
      // The flush order is driven by the test so a gate reading, not a flush,
      // is what ends the episode and no boundary audio is invented.
      FakeMediaRecorder.autoFlush = false;
      const harness = createHarness({
        asrMode: "batch",
        transcribe: ({ index }) =>
          json({ text: index === 0 ? "before playback" : "after playback" }),
      });
      const captions = vi.fn();
      let active = true;
      const session = await harness.openBatchCapture({
        isRelayActive: () => active,
        onCaption: captions,
      });

      // The 0 ms reading sees the candidate's gate open and promotes the first
      // recorder, so words spoken before playback keep its header.
      await vi.advanceTimersByTimeAsync(0);
      const first = FakeMediaRecorder.instances[0]!;
      first.flush("candidate");
      first.flush("candidate");

      // Playback starts. The gate reading between flushes ends the episode
      // without recording a byte of the interviewer.
      active = false;
      await vi.advanceTimersByTimeAsync(250);

      // Playback ends: the probe is discarded and a fresh recording starts.
      active = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(FakeMediaRecorder.instances).toHaveLength(3);
      const recording = FakeMediaRecorder.instances[2]!;
      recording.flush("candidate");

      const line = await session.finalize({ signal: harness.signal });

      const uploads = transcribeBodies(harness);
      expect(uploads).toHaveLength(2);
      // The pre-playback words are kept: one header, candidate flushes only.
      expect(uploads[0]!.audio.startsWith("WEBM-H1|")).toBe(true);
      expect(uploads[0]!.audio).toContain("candidate#1.1");
      expect(uploads[0]!.audio).toContain("candidate#1.2");
      expect(uploads[0]!.audio).not.toContain("WEBM-H2|");
      expect(uploads[0]!.audio).not.toContain("interviewer");
      // The recording after playback starts with its own header: each upload is
      // one complete file, never two recording streams glued together.
      expect(uploads[1]!.audio.startsWith("WEBM-H3|")).toBe(true);
      expect(uploads[1]!.audio).toContain("candidate#3.1");
      expect(uploads[1]!.audio).not.toContain("WEBM-H1|");
      expect(uploads[1]!.audio).not.toContain("interviewer");

      const delivered = [
        line?.text ?? "",
        ...captions.mock.calls.map(
          ([event]) => (event as { text: string }).text,
        ),
      ].join(" ");
      expect(delivered).toContain("before playback");
      expect(delivered).toContain("after playback");
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a trailing window that was never active", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    const session = await harness.openBatchCapture({ isRelayActive: () => false });
    const recorder = FakeMediaRecorder.instances[0]!;

    recorder.emit(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));
    const line = await session.finalize({ signal: harness.signal });

    expect(line).toBeNull();
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(0);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("pins the round-4 rule: drops a window whose gate only opened at mute", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    let active = false;
    const session = await harness.openBatchCapture({ isRelayActive: () => active });
    const recorder = FakeMediaRecorder.instances[0]!;

    // The interviewer holds the floor for the whole window, so the initial
    // eligibility sample reads the gate as closed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    recorder.emit(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));

    // The interviewer finishes exactly when the candidate mutes: the gate
    // opens at the mute boundary, after a window with no eligible frames.
    active = true;

    const line = await session.finalize({ signal: harness.signal });

    expect(line).toBeNull();
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(0);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("returns earlier window text that finishes after mute", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const harness = createHarness({
      asrMode: "batch",
      transcribe: async ({ index }) => {
        if (index === 0) {
          await firstGate;
          return json({ text: "I led a team." });
        }
        return json({ text: "We shipped it." });
      },
    });
    let active = true;
    const captions = vi.fn();
    const session = await harness.openBatchCapture({
      isRelayActive: () => active,
      onCaption: captions,
    });

    const first = FakeMediaRecorder.instances[0]!;
    first.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));
    first.stop(); // closes window 1; its upload is now in flight
    await vi.waitFor(() =>
      expect(
        harness.calls.filter((call) => call.url.endsWith("/transcribe")),
      ).toHaveLength(1),
    );

    // The next window holds the candidate's last words; then the mute lands
    // while the first upload is still running.
    const second = FakeMediaRecorder.instances[1]!;
    second.emit(new Blob([new Uint8Array([2])], { type: "audio/webm" }));
    active = false;

    const finalize = session.finalize({ signal: harness.signal });
    releaseFirst();
    const line = await finalize;

    expect(line).toEqual({
      text: "I led a team. We shipped it.",
      itemId: expect.any(String),
    });
    expect(captions).not.toHaveBeenCalled();
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(2);
  });

  it("releases the microphone before awaiting a bounded transcription upload", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    let observed = false;
    const harness = createHarness({
      asrMode: "batch",
      transcribeTimeoutMs: 100,
      transcribe: ({ signal }) =>
        new Promise<Response>((_resolve, reject) => {
          observed = true;
          const fail = () =>
            reject(new DOMException("The request was aborted.", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        }),
    });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const finalize = session.finalize({ signal: harness.signal });
    await vi.waitFor(() => expect(observed).toBe(true));
    // The recorder flush released the microphone before the upload started.
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    await expect(finalize).rejects.toMatchObject({
      code: "timeout",
      retryable: true,
    });
    await session.stop();
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("surfaces a failed trailing upload and re-uploads it on retry", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    let attempts = 0;
    const harness = createHarness({
      asrMode: "batch",
      transcribe: () => {
        attempts += 1;
        if (attempts === 1) {
          return json(
            {
              error: {
                code: "provider_failed",
                message:
                  "The configured speech provider could not transcribe this recording.",
              },
            },
            502,
          );
        }
        return json({ text: "Rescued answer." });
      },
    });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const failure = await session
      .finalize({ signal: harness.signal })
      .catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(ComposedTransportError);
    expect(failure).toMatchObject({ code: "server_error", retryable: true });
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    // The recording was kept, so the retry uploads the same audio again.
    const retried = await session.finalize({ signal: harness.signal });

    expect(retried).toEqual({ text: "Rescued answer.", itemId: expect.any(String) });
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(2);
  });

  it("treats a no_speech response as silence, not a failure", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({
      asrMode: "batch",
      transcribe: () =>
        json({ error: { code: "no_speech", message: "No speech was detected." } }, 422),
    });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const first = await session.finalize({ signal: harness.signal });
    const second = await session.finalize({ signal: harness.signal });

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(1);
  });

  it("returns the batch tail only once", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const first = await session.finalize({ signal: harness.signal });
    const second = await session.finalize({ signal: harness.signal });

    expect(first).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    expect(second).toBeNull();
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(1);
  });

  it("retries an earlier failed window instead of finalizing a truncated answer", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let delivered = 0;
    const harness = createHarness({
      asrMode: "batch",
      transcribe: async ({ index }) => {
        if (index === 0) {
          await firstGate;
          return json({ error: { code: "provider_failed", message: "failed" } }, 502);
        }
        delivered += 1;
        return json({ text: delivered === 1 ? "I led a team." : "We shipped it." });
      },
    });
    let active = true;
    const session = await harness.openBatchCapture({ isRelayActive: () => active });

    const first = FakeMediaRecorder.instances[0]!;
    first.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));
    first.stop();
    await vi.waitFor(() =>
      expect(
        harness.calls.filter((call) => call.url.endsWith("/transcribe")),
      ).toHaveLength(1),
    );

    // The last window is spoken, then mute lands while the first upload is
    // still in flight. Losing that first window would truncate the answer.
    const second = FakeMediaRecorder.instances[1]!;
    second.emit(new Blob([new Uint8Array([2])], { type: "audio/webm" }));
    active = false;

    const finalize = session.finalize({ signal: harness.signal });
    releaseFirst();
    const line = await finalize;

    expect(line).toEqual({
      text: "I led a team. We shipped it.",
      itemId: expect.any(String),
    });
    // The failed window is retried; neither successful window is re-uploaded.
    expect(
      harness.calls.filter((call) => call.url.endsWith("/transcribe")),
    ).toHaveLength(3);
  });

  it("rejects finalization while an earlier failed window cannot be retried", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({
      asrMode: "batch",
      transcribe: ({ index }) => {
        if (index <= 1) {
          return json(
            { error: { code: "provider_failed", message: "failed" } },
            502,
          );
        }
        return json({ text: index === 2 ? "Rescued answer." : "and the rest." });
      },
    });
    let active = true;
    const session = await harness.openBatchCapture({ isRelayActive: () => active });
    const first = FakeMediaRecorder.instances[0]!;
    first.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));
    first.stop();
    await vi.waitFor(() =>
      expect(
        harness.calls.filter((call) => call.url.endsWith("/transcribe")),
      ).toHaveLength(1),
    );

    const second = FakeMediaRecorder.instances[1]!;
    second.emit(new Blob([new Uint8Array([2])], { type: "audio/webm" }));
    active = false;

    const failure = await session
      .finalize({ signal: harness.signal })
      .catch((cause: unknown) => cause);

    expect(failure).toMatchObject({ code: "server_error", retryable: true });

    const retried = await session.finalize({ signal: harness.signal });

    expect(retried).toEqual({
      text: "Rescued answer. and the rest.",
      itemId: expect.any(String),
    });
  });

  it("pins the 0 ms sample: keeps a short answer muted before the first periodic eligibility sample", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    let active = false;
    const session = await harness.openBatchCapture({ isRelayActive: () => active });
    const recorder = FakeMediaRecorder.instances[0]!;

    // The adapter activates this generation after startCapture resolves. "Yes"
    // is said and muted before the 250 ms sample can observe the window.
    active = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
    active = false;
    recorder.flush("candidate");

    const line = await session.finalize({ signal: harness.signal });

    expect(line).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    // The words are kept as one complete candidate-only recording: the header
    // that opened this recorder, then the flush spoken before mute.
    const uploads = transcribeBodies(harness);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.audio.startsWith("WEBM-H1|")).toBe(true);
    expect(uploads[0]!.audio).toContain("candidate#1.1");
  });

  it("keeps the recorder's closing flush when mute lands before the next timeslice", async () => {
    // Fake timers make the recorder's flush interval deterministic. This is the
    // regression the review found: playback ended just after a 250 ms sample,
    // the candidate said "Yes" and muted, and the only chunk arrived after
    // `stopped` was set, so the answer was reported as silence.
    vi.useFakeTimers();
    try {
      vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
      const harness = createHarness({ asrMode: "batch" });
      let active = false;
      const session = await harness.openBatchCapture({ isRelayActive: () => active });
      const probe = FakeMediaRecorder.instances[0]!;

      // The 0 ms sample reads playback, so the first recorder is a probe. The
      // playback it hears must never be uploaded.
      await vi.advanceTimersByTimeAsync(0);
      probe.flush("interviewer");
      // Playback ends. The first timeslice flush observes the open gate while
      // the 250 ms sample has not run, discards the probe and starts the
      // recording that owns the answer.
      active = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(FakeMediaRecorder.instances).toHaveLength(2);
      const replacement = FakeMediaRecorder.instances[1]!;
      active = false;

      const line = await session.finalize({ signal: harness.signal });

      const uploads = transcribeBodies(harness);
      expect(uploads).toHaveLength(1);
      // The only audio this scenario produces is the flush delivered at `stop`:
      // no candidate timeslice ran before mute. The transcript text alone would
      // not prove that, so assert the exact bytes that reached `/transcribe`.
      expect(uploads[0]!.audio).toBe("CLOSING|");
      expect(line).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
      expect(replacement.start).toHaveBeenCalledWith(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uploads the candidate bytes recorded before mute, not just the closing flush", async () => {
    // Control for the timeslice regression: the replacement records real
    // candidate audio before mute, so the upload can be checked for those exact
    // bytes instead of relying on the fixed `/transcribe` stub.
    vi.useFakeTimers();
    try {
      vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
      const harness = createHarness({ asrMode: "batch" });
      let active = false;
      const session = await harness.openBatchCapture({ isRelayActive: () => active });
      const probe = FakeMediaRecorder.instances[0]!;

      // Playback audio heard by the probe must never reach `/transcribe`.
      await vi.advanceTimersByTimeAsync(0);
      probe.flush("interviewer");
      active = true;
      await vi.advanceTimersByTimeAsync(100);
      expect(FakeMediaRecorder.instances).toHaveLength(2);
      const replacement = FakeMediaRecorder.instances[1]!;

      // The candidate speaks before the next gate sample and before mute.
      replacement.flush("candidate");
      active = false;

      const line = await session.finalize({ signal: harness.signal });

      const uploads = transcribeBodies(harness);
      expect(uploads).toHaveLength(1);
      // One complete recording: the replacement's header, the candidate's
      // words, then its closing flush. The probe's playback is absent.
      expect(uploads[0]!.audio).toBe("WEBM-H2|candidate#2.1|CLOSING|");
      expect(uploads[0]!.audio).not.toContain("interviewer");
      expect(line).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
      expect(replacement.start).toHaveBeenCalledWith(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts batch capture after finalize without leaking the old recorder or track", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    const harness = createHarness({ asrMode: "batch" });
    const first = await harness.openBatchCapture();
    const firstRecorder = FakeMediaRecorder.instances[0]!;
    firstRecorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const firstLine = await first.finalize({ signal: harness.signal });
    expect(firstLine).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    expect(firstRecorder.stop).toHaveBeenCalled();
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    const second = await harness.openBatchCapture();
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    const secondRecorder = FakeMediaRecorder.instances[1]!;
    secondRecorder.emit(new Blob([new Uint8Array([2])], { type: "audio/webm" }));

    const secondLine = await second.finalize({ signal: harness.signal });
    expect(secondLine).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    expect(harness.tracks[1]!.stop).toHaveBeenCalledTimes(1);

    await second.stop();
    await second.stop();
  });

  it("settles a pending recorder flush on disposal instead of waiting forever", async () => {
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    // This recorder models a device that never delivers its `stop` event.
    FakeMediaRecorder.deferStop = true;
    const harness = createHarness({ asrMode: "batch", finalizeTimeoutMs: 25 });
    const session = await harness.openBatchCapture();
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.flush("candidate");

    // Mute is waiting for the recorder's final chunk when disposal joins the
    // same flush. Only the bounded timeout can settle both and release tracks.
    const finalize = session.finalize({ signal: harness.signal });
    await vi.waitFor(() => expect(recorder.stop).toHaveBeenCalledTimes(1));

    const outcome = await Promise.race([
      harness.transport.dispose().then(() => "disposed" as const),
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 1_000),
      ),
    ]);

    expect(outcome).toBe("disposed");
    await expect(finalize).resolves.toBeNull();
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);
  });

  it("restarts stream capture after finalize and after stop without leaking the bridge", async () => {
    const harness = createHarness();
    const first = await harness.openCapture();
    first.source.emitMessage({ type: "partial", text: "I led a team" });

    await first.session.finalize({ signal: harness.signal });
    expect(first.source.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    const second = await harness.openCapture({}, 1);
    expect(second.source).not.toBe(first.source);
    second.source.emitMessage({ type: "partial", text: "We shipped it" });
    await second.session.stop();
    expect(second.source.closed).toBe(true);

    const third = await harness.openCapture({}, 2);
    await third.session.stop();
    await third.session.stop();

    expect(harness.tracks[2]!.stop).toHaveBeenCalledTimes(1);
    expect(
      harness.calls.filter(
        (call) => call.method === "DELETE" && call.url.includes("/asr/stream"),
      ),
    ).toHaveLength(3);
  });

  it("closes the bridge when relay startup fails after the stream is ready", async () => {
    const errors: unknown[] = [];
    const harness = createHarness({ relayStartFailures: 1 });
    const capture = harness.transport.startCapture(
      {
        isRelayActive: () => true,
        onCaption: () => undefined,
        onError: (cause) => errors.push(cause),
      },
      { signal: harness.signal },
    );
    await vi.waitFor(() => expect(harness.sources).toHaveLength(1));
    harness.sources[0]!.emitMessage({ type: "ready", streamId: "stream-1" });

    const failure = await capture.catch((cause: unknown) => cause);

    // Startup rejects the capture; it does not report through onError.
    expect(failure).toMatchObject({ code: "capture_failed", retryable: true });
    expect(errors).toEqual([]);
    // The provider stream is released exactly once instead of leaking its
    // EventSource and holding a per-interview stream slot.
    expect(
      harness.calls.filter(
        (call) => call.method === "DELETE" && call.url.includes("/asr/stream"),
      ),
    ).toHaveLength(1);
    expect(harness.sources[0]!.closed).toBe(true);
    expect(harness.tracks[0]!.stop).toHaveBeenCalled();

    // Nothing stale is left registered: the next attempt opens its own bridge
    // and the failed one stays closed.
    const second = await harness.openCapture({}, 1);
    expect(harness.sources).toHaveLength(2);
    expect(harness.sources[0]!.closed).toBe(true);
    expect(harness.sources[1]!.closed).toBe(false);
    await second.session.stop();
    expect(harness.sources[1]!.closed).toBe(true);
  });

  it("pins the closing segment: mute during a deferred stop still finalizes its final blob", async () => {
    // Regression 6213620259 finding 1: `stopRecorder` used to clear `segment`
    // before the browser delivered the closing `dataavailable`/`stop` pair. A
    // mute in that gap found no segment, returned null, and the later `onstop`
    // found no finalizer: the candidate's last words were lost without error.
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    FakeMediaRecorder.autoFlush = false;
    const harness = createHarness({ asrMode: "batch" });
    let active = true;
    const session = await harness.openBatchCapture({
      isRelayActive: () => active,
    });
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.flush("candidate");

    // The gate closes and the 250 ms sample stops the recorder, but its stop
    // event is still in flight.
    FakeMediaRecorder.deferStop = true;
    active = false;
    await vi.waitFor(() => expect(recorder.stop).toHaveBeenCalledTimes(1));
    expect(FakeMediaRecorder.instances).toHaveLength(1);

    const finalize = session.finalize({ signal: harness.signal });
    recorder.deliverStop();
    const line = await finalize;

    expect(line).toEqual({ text: "Trailing words.", itemId: expect.any(String) });
    const uploads = transcribeBodies(harness);
    expect(uploads).toHaveLength(1);
    // The audio collected before the stop is the tail, not dropped because
    // `segment` was already null when mute arrived.
    expect(uploads[0]!.audio).toContain("candidate#1.1");
  });

  it("pins recorder ownership: a rotation stop cannot start a second recorder behind its replacement", async () => {
    // Regression 6213620259 finding 2: after a rotation cleared `segment`, the
    // gate sample started a recorder, then the old `onstop` started another
    // without checking ownership. Two recorders owned the same speech and one
    // was never rotated.
    vi.useFakeTimers();
    try {
      vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
      FakeMediaRecorder.autoFlush = false;
      const harness = createHarness({ asrMode: "batch" });
      const session = await harness.openBatchCapture({
        isRelayActive: () => true,
      });
      const first = FakeMediaRecorder.instances[0]!;
      first.flush("candidate");

      FakeMediaRecorder.deferStop = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(first.stop).toHaveBeenCalledTimes(1);
      expect(FakeMediaRecorder.instances).toHaveLength(1);

      // The gate sample lands while the closing recorder still owns capture.
      await vi.advanceTimersByTimeAsync(250);
      expect(FakeMediaRecorder.instances).toHaveLength(1);

      // The stop event starts exactly one replacement.
      FakeMediaRecorder.deferStop = false;
      first.deliverStop();
      expect(FakeMediaRecorder.instances).toHaveLength(2);
      const second = FakeMediaRecorder.instances[1]!;
      second.flush("candidate");

      const line = await session.finalize({ signal: harness.signal });
      expect(line?.text).toBe("Trailing words. Trailing words.");
      const uploads = transcribeBodies(harness);
      // One upload for the rotated episode, one for the replacement tail.
      expect(uploads).toHaveLength(2);
      expect(uploads[0]!.audio).toContain("candidate#1.1");
      expect(uploads[1]!.audio).toContain("candidate#2.1");
      // No recorder is left live and unrotated.
      expect(
        FakeMediaRecorder.instances.every((recorder) => recorder.state === "inactive"),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins terminal capture errors: a replacement recorder that cannot start reports and releases", async () => {
    // Regression 6213620259 finding 3: the replacement was stored before
    // `start()`. A throw left a dead segment that the next gate sample saw as
    // live, so the candidate spoke into silence with no error.
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    FakeMediaRecorder.autoFlush = false;
    const onError = vi.fn();
    const harness = createHarness({ asrMode: "batch" });
    let active = false;
    await harness.openBatchCapture({
      isRelayActive: () => active,
      onError,
    });
    const probe = FakeMediaRecorder.instances[0]!;
    // Let the 0 ms sample mark the startup recorder as a probe.
    await new Promise((resolve) => setTimeout(resolve, 0));

    FakeMediaRecorder.failStartForSerial = 2;
    active = true;
    // The probe hears the gate open, is discarded, and its replacement cannot
    // start. This must not throw out of the recorder event handler.
    expect(() => probe.flush("candidate")).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    const cause = onError.mock.calls[0]![0];
    expect(cause).toBeInstanceOf(ComposedTransportError);
    expect(cause).toMatchObject({ code: "capture_failed", retryable: true });
    // Nothing is left recording against a dead capture, and the microphone is
    // released so the adapter's Retry can open a fresh one.
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    expect(FakeMediaRecorder.instances[1]!.state).toBe("inactive");
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    const retry = await harness.openBatchCapture();
    expect(FakeMediaRecorder.instances).toHaveLength(3);
    await retry.stop();
  });

  it("pins terminal capture errors: a replacement recorder that cannot be constructed reports and releases", async () => {
    // Same terminal path as a failed `start()`, reached before `start()` can
    // run. A construction throw must not escape the recorder callback with the
    // microphone still acquired and no error reported.
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    FakeMediaRecorder.autoFlush = false;
    const onError = vi.fn();
    const harness = createHarness({ asrMode: "batch" });
    let active = false;
    await harness.openBatchCapture({
      isRelayActive: () => active,
      onError,
    });
    const probe = FakeMediaRecorder.instances[0]!;
    // Let the 0 ms sample mark the startup recorder as a probe.
    await new Promise((resolve) => setTimeout(resolve, 0));

    FakeMediaRecorder.failConstructorForSerial = 2;
    active = true;
    // The probe hears the gate open, is discarded, and its replacement cannot
    // even be constructed. This must not throw out of the recorder handler.
    expect(() => probe.flush("candidate")).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    const cause = onError.mock.calls[0]![0];
    expect(cause).toBeInstanceOf(ComposedTransportError);
    expect(cause).toMatchObject({ code: "capture_failed", retryable: true });
    // No live recorder is left behind and the microphone is released so the
    // adapter's Retry can open a fresh capture.
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    expect(FakeMediaRecorder.instances[1]!.state).toBe("inactive");
    expect(FakeMediaRecorder.instances[1]!.start).not.toHaveBeenCalled();
    expect(harness.tracks[0]!.stop).toHaveBeenCalledTimes(1);

    FakeMediaRecorder.failConstructorForSerial = null;
    const retry = await harness.openBatchCapture();
    expect(FakeMediaRecorder.instances).toHaveLength(3);
    await retry.stop();
  });
});

describe("interviewer composed transport microphone choice", () => {
  it("captures from the microphone the candidate chose before joining", async () => {
    const harness = createHarness({ micDeviceId: "mic-42" });
    await harness.openCapture();
    expect(harness.micConstraints[0]).toEqual({
      audio: { deviceId: { exact: "mic-42" } },
    });
  });

  it("asks for the browser default when no microphone was chosen", async () => {
    const harness = createHarness();
    await harness.openCapture();
    expect(harness.micConstraints[0]).toEqual({ audio: true });
  });
});
