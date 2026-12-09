import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePcm16Base64, toBase64 } from "@/lib/interview/planner/audio-capture";
import { mergePcmBase64 } from "@/lib/interview/interview-room/pcm-upload";
import { ComposedTransportError } from "../adapters/composed";
import { createPlannerComposedTransport } from "./planner-composed";

interface FakeProcessor {
  onaudioprocess:
    | ((event: { inputBuffer: { getChannelData: (channel: number) => Float32Array } }) => void)
    | null;
  connect: () => void;
  disconnect: () => void;
}

interface FakeSource {
  buffer: unknown;
  onended: (() => void) | null;
  connect: () => void;
  disconnect: () => void;
  start: (when?: number) => void;
  stop: () => void;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state = "running";
  currentTime = 0;
  destination = {};
  processors: FakeProcessor[] = [];
  sources: FakeSource[] = [];
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = "closed";
  });

  constructor(public options?: AudioContextOptions) {
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }

  createScriptProcessor() {
    const processor: FakeProcessor = {
      onaudioprocess: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.processors.push(processor);
    return processor;
  }

  createBuffer(_channels: number, length: number, sampleRate: number) {
    return {
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    };
  }

  createBufferSource() {
    const source: FakeSource = {
      buffer: null,
      onended: null,
      connect: vi.fn(),
      disconnect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
    this.sources.push(source);
    return source;
  }
}

class FakeAudio {
  static instances: FakeAudio[] = [];
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** Mirrors the browser's `playing` event so the start edge is observable. */
  onplaying: (() => void) | null = null;
  play = vi.fn(async () => {
    queueMicrotask(() => {
      this.onplaying?.();
      this.onended?.();
    });
  });
  pause = vi.fn(() => {});
  src: string;

  constructor(src: string) {
    this.src = src;
    FakeAudio.instances.push(this);
  }
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  url: string;
  close = vi.fn(() => {
    this.closed = true;
  });

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  fail(): void {
    this.onerror?.();
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  /**
   * Opt in to the browser's timeslice behaviour: a chunk every `timeslice` ms
   * while recording. Off by default so tests that emit windows by hand keep
   * exact control over every chunk.
   */
  static flushOnTimeslice = false;
  /**
   * Make the next `start` throw, modelling a recorder that cannot restart
   * after its generation was rolled. The constructor still succeeds, as a real
   * MediaRecorder may fail only once it is asked to record.
   */
  static failNextStart = false;
  /**
   * The WebM initialisation data a real recorder writes into its first chunk:
   * EBML magic plus one byte that identifies the recorder generation. It is
   * prepended to the first blob this instance emits, never to later ones, so a
   * stream that starts at a later chunk can be told apart from a headerless
   * fragment. This models the contract, not the browser's byte layout.
   */
  readonly header = new Uint8Array([
    0x1a, 0x45, 0xdf, 0xa3, FakeMediaRecorder.instances.length,
  ]);
  mimeType = "audio/webm";
  state: "inactive" | "recording" = "inactive";
  stopBlob: Blob | null = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  private sliceTimer: ReturnType<typeof setInterval> | null = null;
  private emittedFirst = false;
  start = vi.fn((timeslice?: number) => {
    if (FakeMediaRecorder.failNextStart) {
      FakeMediaRecorder.failNextStart = false;
      throw new Error("MediaRecorder could not start");
    }
    this.state = "recording";
    if (!FakeMediaRecorder.flushOnTimeslice || !timeslice) return;
    this.sliceTimer = setInterval(() => {
      if (this.state !== "recording") return;
      this.emit(new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }));
    }, timeslice);
  });
  stop = vi.fn(() => {
    if (this.state === "inactive") return;
    this.state = "inactive";
    if (this.sliceTimer) {
      clearInterval(this.sliceTimer);
      this.sliceTimer = null;
    }
    if (this.stopBlob) this.emit(this.stopBlob);
    this.onstop?.();
  });
  stream: unknown;

  constructor(stream: unknown) {
    this.stream = stream;
    FakeMediaRecorder.instances.push(this);
  }

  emit(data: Blob): void {
    const first = !this.emittedFirst;
    this.emittedFirst = true;
    this.ondataavailable?.({
      data: first ? new Blob([this.header, data], { type: data.type }) : data,
    });
  }
}

interface FetchRoute {
  match: (url: string, init: RequestInit) => boolean;
  handle: (url: string, init: RequestInit) => Response | Promise<Response>;
}

const fetchMock = vi.fn();
let routes: FetchRoute[] = [];
let fakeTrack: { stop: ReturnType<typeof vi.fn> };

function route(
  match: FetchRoute["match"],
  handle: FetchRoute["handle"],
): void {
  routes.push({ match, handle });
}

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    blob: async () => new Blob([JSON.stringify(body)], { type: "application/json" }),
    body: null,
  } as unknown as Response;
}

function pcmStream(samples: readonly number[] = [0, 0]): Response {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  samples.forEach((sample, index) => {
    view.setInt16(index * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  });
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "audio/L16; rate=24000; channels=1" }),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    blob: async () => new Blob([bytes], { type: "audio/L16" }),
  } as unknown as Response;
}

function unaryAudio(): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "audio/mpeg" }),
    body: null,
    blob: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/mpeg" }),
  } as unknown as Response;
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

function uploadedBytes(body: Record<string, unknown>): Uint8Array {
  return new Uint8Array(Buffer.from(String(body.audioBase64), "base64"));
}

/** First index of `needle` in `haystack`, or -1. */
function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function byte(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function isTurn(url: string, init: RequestInit): boolean {
  return url.endsWith("/turn") && init.method === "POST";
}

function isConfig(url: string, init: RequestInit): boolean {
  return url.endsWith("/asr/config") && (init.method ?? "GET") === "GET";
}

function isBatch(url: string, init: RequestInit): boolean {
  return url.endsWith("/asr/batch") && init.method === "POST";
}

function isUpload(url: string, init: RequestInit): boolean {
  return url.includes("/asr/stream?") && init.method === "POST";
}

function isDelete(url: string, init: RequestInit): boolean {
  return url.includes("/asr/stream?") && init.method === "DELETE";
}

function captureHandlers(overrides: Partial<{
  isRelayActive: () => boolean;
  onCaption: (line: { text: string; itemId?: string; final: boolean }) => void;
  onError: (cause: unknown) => void;
}> = {}) {
  return {
    isRelayActive: overrides.isRelayActive ?? (() => true),
    onCaption: overrides.onCaption ?? vi.fn(),
    onError: overrides.onError ?? vi.fn(),
  };
}

async function beginCapture(
  transport: ReturnType<typeof createPlannerComposedTransport>,
  handlers: ReturnType<typeof captureHandlers>,
  signal: AbortSignal,
) {
  route(isConfig, () => json({ mode: "stream", providerName: "test" }));
  const pending = transport.startCapture(handlers, { signal });
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const source = FakeEventSource.instances[0]!;
  source.emit({ type: "ready", streamId: "stream-1" });
  const session = await pending;
  const context = FakeAudioContext.instances[FakeAudioContext.instances.length - 1]!;
  return { session, source, context };
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function beginBatchCapture(
  transport: ReturnType<typeof createPlannerComposedTransport>,
  handlers: ReturnType<typeof captureHandlers>,
  signal: AbortSignal,
  activate?: () => void,
) {
  route(isConfig, () => json({ mode: "batch", providerName: "test" }));
  const session = await transport.startCapture(handlers, { signal });
  // The adapter marks the capture generation active only after startCapture
  // resolves, so the transport samples the relay gate on the next task. Model
  // that ordering instead of sampling while the generation is still pending.
  activate?.();
  await nextTask();
  return session;
}

function emitWindow(context: FakeAudioContext, sample: number): void {
  const processor = context.processors[0];
  processor?.onaudioprocess?.({
    inputBuffer: { getChannelData: () => new Float32Array([sample]) },
  });
}

beforeEach(() => {
  routes = [];
  FakeAudioContext.instances = [];
  FakeAudio.instances = [];
  FakeEventSource.instances = [];
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.flushOnTimeslice = false;
  FakeMediaRecorder.failNextStart = false;
  fakeTrack = { stop: vi.fn() };

  fetchMock.mockReset();
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const requestInit = init ?? {};
    const selected = routes.find((candidate) => candidate.match(url, requestInit));
    if (!selected) {
      return Promise.reject(
        new Error(`Unexpected request: ${requestInit.method ?? "GET"} ${url}`),
      );
    }
    return Promise.resolve(selected.handle(url, requestInit));
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [fakeTrack],
      })),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  FakeMediaRecorder.flushOnTimeslice = false;
  FakeMediaRecorder.failNextStart = false;
});

describe("planner composed transport", () => {
  it("uses the server's composed reply for the opening", async () => {
    route(isTurn, () =>
      json({
        result: {
          reply: "Hello Ada. Tell me about the project you are most proud of.",
          missingFields: [],
          config: null,
          ready: false,
        },
      }),
    );
    const transport = createPlannerComposedTransport({ generationId: "gen/1" });

    const opening = await transport.open(
      {
        candidateName: "Ada",
        greeting: "Welcome Ada, this is a mock interview.",
        asksReady: true,
      },
      { signal: new AbortController().signal },
    );

    expect(opening.utterances).toEqual([
      { text: "Hello Ada. Tell me about the project you are most proud of." },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/v1/interviews/composed-generation/gen%2F1/turn");
    expect(bodyOf(init)).toEqual({ messages: [] });

    await transport.dispose();
  });

  it("posts the turn history and deduplicates a retried idempotency key", async () => {
    let calls = 0;
    route(isTurn, () => {
      calls += 1;
      return json({
        result: {
          reply: calls === 1 ? "Welcome. First question?" : `Reply ${calls}.`,
          missingFields: [],
          config: null,
          ready: calls === 3,
        },
      });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const signal = new AbortController().signal;

    await transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal },
    );
    const first = await transport.submitTurn(
      { text: "I built a thing.", source: "voice", idempotencyKey: "key-1" },
      { signal },
    );
    expect(first).toEqual({
      utterances: [{ text: "Reply 2." }],
      endCall: false,
    });

    const retried = await transport.submitTurn(
      { text: "different words", source: "voice", idempotencyKey: "key-1" },
      { signal },
    );
    expect(retried).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const second = await transport.submitTurn(
      { text: "A second answer.", source: "typed", idempotencyKey: "key-2" },
      { signal },
    );
    expect(second.endCall).toBe(true);

    const [url, init] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(url).toBe("/api/v1/interviews/composed-generation/gen-1/turn");
    expect(bodyOf(init)).toEqual({
      messages: [
        { role: "agent", content: "Welcome. First question?" },
        { role: "candidate", content: "I built a thing." },
        { role: "agent", content: "Reply 2." },
        { role: "candidate", content: "A second answer." },
      ],
    });
    expect(new Headers(init.headers).get("x-idempotency-key")).toBe("key-2");

    await transport.dispose();
  });

  it("queues a submit sent during a slow opening behind the greeting", async () => {
    const openingGate = deferred<Response>();
    let turnCalls = 0;
    const reply = (text: string) =>
      json({
        result: { reply: text, missingFields: [], config: null, ready: false },
      });
    route(isTurn, (_url, init) => {
      const body = bodyOf(init) as { messages?: unknown[] };
      if (Array.isArray(body.messages) && body.messages.length === 0) {
        return openingGate.promise;
      }
      turnCalls += 1;
      return reply(`Reply ${turnCalls}.`);
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const signal = new AbortController().signal;

    const opening = transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal },
    );
    // A typed answer submitted while the greeting request is still in flight.
    const submit = transport.submitTurn(
      { text: "Typed during connect", source: "typed", idempotencyKey: "key-1" },
      { signal },
    );
    let submitSettled = false;
    void submit.then(
      () => {
        submitSettled = true;
      },
      () => {
        submitSettled = true;
      },
    );
    await nextTask();

    // The answer must wait for the opening, and only the opening may be sent.
    expect(submitSettled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    openingGate.resolve(reply("Welcome. First question?"));
    await opening;
    const first = await submit;
    expect(first.utterances).toEqual([{ text: "Reply 1." }]);

    // The greeting and the typed answer must both survive into the next
    // request; the reply must be preserved after them.
    const [, submitInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(bodyOf(submitInit)).toEqual({
      messages: [
        { role: "agent", content: "Welcome. First question?" },
        { role: "candidate", content: "Typed during connect" },
      ],
    });
    await transport.submitTurn(
      { text: "Second answer.", source: "typed", idempotencyKey: "key-2" },
      { signal },
    );
    const [, nextInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(bodyOf(nextInit)).toEqual({
      messages: [
        { role: "agent", content: "Welcome. First question?" },
        { role: "candidate", content: "Typed during connect" },
        { role: "agent", content: "Reply 1." },
        { role: "candidate", content: "Second answer." },
      ],
    });

    await transport.dispose();
  });

  it("rejects a submit sent during a failed opening without posting it", async () => {
    const openingGate = deferred<Response>();
    route(isTurn, (_url, init) => {
      const body = bodyOf(init) as { messages?: unknown[] };
      if (Array.isArray(body.messages) && body.messages.length === 0) {
        return openingGate.promise;
      }
      return json({
        result: { reply: "unexpected", missingFields: [], config: null, ready: false },
      });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const signal = new AbortController().signal;

    const openingError = transport
      .open(
        { candidateName: null, greeting: "ignored", asksReady: false },
        { signal },
      )
      .catch((cause: unknown) => cause);
    const submitError = transport
      .submitTurn(
        { text: "Typed during connect", source: "typed", idempotencyKey: "key-1" },
        { signal },
      )
      .catch((cause: unknown) => cause);
    await nextTask();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    openingGate.resolve(
      json({ error: { code: "provider_failed", message: "Model unavailable." } }, 502),
    );
    const openFailure = await openingError;
    const submitFailure = await submitError;

    expect(openFailure).toBeInstanceOf(ComposedTransportError);
    // The racing submit rejects with the opening's error instead of silently
    // dropping the answer or posting it with no interview context.
    expect(submitFailure).toBe(openFailure);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("falls back from a refused speech stream to unary exactly once", async () => {
    const streamCalls: string[] = [];
    const unaryCalls: string[] = [];
    route(
      (url) => url.endsWith("/tts/stream"),
      (url) => {
        streamCalls.push(url);
        return json(
          { error: { code: "stream_unsupported", message: "Streaming is unavailable." } },
          409,
        );
      },
    );
    route(
      (url) => url.endsWith("/tts"),
      (url) => {
        unaryCalls.push(url);
        return unaryAudio();
      },
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });

    await transport.speak(
      { text: "One streamed reply." },
      { signal: new AbortController().signal },
    );

    expect(streamCalls).toHaveLength(1);
    expect(unaryCalls).toHaveLength(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0]!.play).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("reports the first scheduled audio of a streamed reply exactly once", async () => {
    route(
      (url) => url.endsWith("/tts/stream"),
      () => pcmStream(),
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const onStart = vi.fn();

    await transport.speak(
      { text: "One streamed reply." },
      { signal: new AbortController().signal, onStart },
    );

    expect(onStart).toHaveBeenCalledTimes(1);
    const context = FakeAudioContext.instances.at(-1);
    expect(context?.sources[0]?.start).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("reports the start of a unary fallback exactly once", async () => {
    route(
      (url) => url.endsWith("/tts/stream"),
      () =>
        json(
          { error: { code: "stream_unsupported", message: "Streaming is unavailable." } },
          409,
        ),
    );
    route(
      (url) => url.endsWith("/tts"),
      () => unaryAudio(),
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const onStart = vi.fn();

    await transport.speak(
      { text: "One streamed reply." },
      { signal: new AbortController().signal, onStart },
    );

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0]!.play).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("speaks the closing line through the unary route only", async () => {
    const streamCalls: string[] = [];
    const unaryCalls: string[] = [];
    route(
      (url) => url.endsWith("/tts/stream"),
      (url) => {
        streamCalls.push(url);
        return pcmStream();
      },
    );
    route(
      (url) => url.endsWith("/tts"),
      (url) => {
        unaryCalls.push(url);
        return unaryAudio();
      },
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });

    await transport.speakClosing?.("Thanks for practising.");

    expect(streamCalls).toHaveLength(0);
    expect(unaryCalls).toHaveLength(1);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0]!.src).toBeTruthy();

    await transport.dispose();
  });

  it("relays active windows in order and coalesces the queued ones", async () => {
    const firstResponse = deferred<Response>();
    const posted: string[] = [];
    route(isUpload, (_url, init) => {
      const audio = bodyOf(init).audioBase64;
      posted.push(String(audio));
      return posted.length === 1 ? firstResponse.promise : json({ ok: true });
    });

    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const { session, context } = await beginCapture(transport, handlers, controller.signal);

    active = false;
    emitWindow(context, 0.9);
    await Promise.resolve();
    expect(posted).toHaveLength(0);
    active = true;

    emitWindow(context, 0.1);
    await vi.waitFor(() => expect(posted).toHaveLength(1));

    emitWindow(context, 0.2);
    emitWindow(context, -0.3);
    firstResponse.resolve(json({ ok: true }));
    await vi.waitFor(() => expect(posted).toHaveLength(2));

    const windowA = encodePcm16Base64(new Float32Array([0.1]));
    const windowB = encodePcm16Base64(new Float32Array([0.2]));
    const windowC = encodePcm16Base64(new Float32Array([-0.3]));
    expect(posted[0]).toBe(windowA);
    expect(posted[1]).toBe(mergePcmBase64([windowB, windowC]));

    await session.stop();
    await transport.dispose();
  });

  it("finalizes the trailing transcript once and suppresses the late caption", async () => {
    let source: FakeEventSource | null = null;
    route(isDelete, () => {
      source?.emit({ type: "transcript", text: "I led a team to launch it." });
      source?.emit({ type: "final", decisive: true });
      return json({ ok: true });
    });

    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const captions: Array<{ text: string; itemId?: string; final: boolean }> = [];
    const handlers = captureHandlers({
      onCaption: (line) => captions.push(line),
    });
    const started = await beginCapture(transport, handlers, controller.signal);
    source = started.source;

    source.emit({ type: "partial", text: "I led a team" });
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({ text: "I led a team", final: false });

    const first = await started.session.finalize({ signal: controller.signal });
    expect(first).toEqual({
      text: "I led a team to launch it.",
      itemId: expect.any(String),
    });
    expect(captions).toHaveLength(1);

    const second = await started.session.finalize({ signal: controller.signal });
    expect(second).toBeNull();

    await started.session.stop();
    await transport.dispose();
  });

  it("waits for the provider final before returning the trailing answer", async () => {
    const gate = deferred<void>();
    let deleteStarted = false;
    let source: FakeEventSource | null = null;
    route(isDelete, async () => {
      deleteStarted = true;
      source?.emit({ type: "transcript", text: "I led a team" });
      await gate.promise;
      return json({ ok: true });
    });

    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const started = await beginCapture(transport, handlers, controller.signal);
    source = started.source;

    started.source.emit({ type: "partial", text: "I led" });
    const finalize = started.session.finalize({ signal: controller.signal });
    await vi.waitFor(() => expect(deleteStarted).toBe(true));

    gate.resolve();
    // Let DELETE settle and the tail wait start before the provider final.
    await new Promise((resolve) => setTimeout(resolve, 0));
    started.source.emit({ type: "transcript", text: "I led a team to launch it." });
    started.source.emit({ type: "final", decisive: true });

    await expect(finalize).resolves.toEqual({
      text: "I led a team to launch it.",
      itemId: expect.any(String),
    });

    await started.session.stop();
    await transport.dispose();
  });

  it("waits for the tail even when DELETE is refused for a closed stream", async () => {
    route(isDelete, () => json({ error: { code: "stream_unavailable" } }, 409));
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const started = await beginCapture(transport, handlers, controller.signal);

    started.source.emit({ type: "partial", text: "I led" });
    const finalize = started.session.finalize({ signal: controller.signal });
    // The DELETE has been answered with 409 and the bounded tail wait is now
    // pending: the provider final still arrives and must be returned, not
    // discarded because the stream had already closed server-side.
    await new Promise((resolve) => setTimeout(resolve, 0));
    started.source.emit({ type: "transcript", text: "I led a team to launch it." });
    started.source.emit({ type: "final", decisive: true });

    await expect(finalize).resolves.toEqual({
      text: "I led a team to launch it.",
      itemId: expect.any(String),
    });

    await started.session.stop();
    await transport.dispose();
  });

  it("returns the captured draft when a refused stream never delivers a tail", async () => {
    route(isDelete, () => json({ error: { code: "stream_unavailable" } }, 409));
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const started = await beginCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    started.source.emit({
      type: "transcript",
      text: "The words captured before the close.",
    });

    vi.useFakeTimers();
    try {
      const finalize = started.session.finalize({ signal: controller.signal });
      // The bounded wait expires without a provider final; the captured draft
      // is still the answer that was heard, so it is submitted as-is.
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(finalize).resolves.toEqual({
        text: "The words captured before the close.",
        itemId: expect.any(String),
      });
    } finally {
      vi.useRealTimers();
    }

    await started.session.stop();
    await transport.dispose();
  });

  it("does not submit a stream draft when the PCM drain loses a window", async () => {
    const firstUpload = deferred<Response>();
    const posted: string[] = [];
    let source: FakeEventSource | null = null;
    route(isUpload, (_url, init) => {
      posted.push(String(bodyOf(init).audioBase64));
      return posted.length === 1
        ? firstUpload.promise
        : json({ error: { code: "provider_failed" } }, 502);
    });
    route(isDelete, () => {
      source?.emit({ type: "transcript", text: "I built the API." });
      source?.emit({ type: "final", decisive: true });
      return json({ ok: true });
    });

    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const errors: unknown[] = [];
    const handlers = captureHandlers({
      onError: (cause) => {
        errors.push(cause);
      },
    });
    const started = await beginCapture(transport, handlers, controller.signal);
    source = started.source;
    // The provider already heard these words before the failing window.
    source.emit({ type: "transcript", text: "I built the API." });

    emitWindow(started.context, 0.5);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    // Queued behind the stalled first POST, so it is the drain's last upload.
    emitWindow(started.context, 0.6);
    const finalize = started.session.finalize({ signal: controller.signal });
    firstUpload.resolve(json({ ok: true }));
    await vi.waitFor(() => expect(posted).toHaveLength(2));

    // The second window's POST failed, so the draft's audio never fully
    // arrived. No text may be returned for submission; the adapter has already
    // been told the capture is dead and recovery opens a fresh capture.
    await expect(finalize).resolves.toBeNull();
    expect(posted).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "mic_failed", retryable: true });
    expect(fakeTrack.stop).toHaveBeenCalled();

    await transport.dispose();
  });

  it("releases the capture when the PCM relay cannot start", async () => {
    route(isConfig, () => json({ mode: "stream", providerName: "test" }));
    class BrokenAudioContext {
      constructor() {
        throw new Error("Audio is unavailable.");
      }
    }
    vi.stubGlobal("AudioContext", BrokenAudioContext);

    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const handlers = captureHandlers();
    const controller = new AbortController();
    const pending = transport.startCapture(handlers, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    FakeEventSource.instances[0]!.emit({ type: "ready", streamId: "stream-1" });

    await expect(pending).rejects.toMatchObject({
      code: "mic_failed",
      retryable: true,
    });
    expect(fakeTrack.stop).toHaveBeenCalledTimes(1);

    // The failed runtime must not stay registered and block the next attempt.
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const retry = transport.startCapture(handlers, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    FakeEventSource.instances[1]!.emit({ type: "ready", streamId: "stream-2" });
    const session = await retry;
    await session.stop();
    await transport.dispose();
  });

  it("captures from the microphone the candidate chose before joining", async () => {
    route(isConfig, () => json({ mode: "stream", providerName: "test" }));
    const transport = createPlannerComposedTransport({
      generationId: "gen-mic",
      micDeviceId: "mic-42",
    });
    const controller = new AbortController();
    const pending = transport.startCapture(captureHandlers(), {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    FakeEventSource.instances[0]!.emit({ type: "ready", streamId: "stream-mic" });
    const session = await pending;

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: { deviceId: { exact: "mic-42" } },
    });

    await session.stop();
    await transport.dispose();
  });

  it("cancels a stream handshake when the caller aborts", async () => {
    route(isConfig, () => json({ mode: "stream", providerName: "test" }));
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const pending = transport.startCapture(handlers, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    const source = FakeEventSource.instances[0]!;

    controller.abort();
    source.emit({ type: "ready", streamId: "stream-1" });

    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(source.close).toHaveBeenCalledTimes(1);
    expect(fakeTrack.stop).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("reports a ready opening to the result observer", async () => {
    const config = {
      purpose: "practice",
      jobRole: "Engineer",
      jobDescription: "Build",
      strictness: "balanced",
      category: "technical",
    };
    route(isTurn, () =>
      json({
        result: {
          reply: "The plan is ready.",
          missingFields: [],
          config,
          ready: true,
        },
      }),
    );
    const onResult = vi.fn();
    const transport = createPlannerComposedTransport({
      generationId: "gen-1",
      onResult,
    });

    const opening = await transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal: new AbortController().signal },
    );

    expect(opening.utterances).toEqual([{ text: "The plan is ready." }]);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ config, ready: true }),
    );

    await transport.dispose();
  });

  it("redacts URLs, credentials and control characters from failures", async () => {
    route(isTurn, () =>
      json(
        {
          error: {
            code: "provider_failed",
            message:
              "Upstream https://api.example.test/v1?token=secret-token failed for key=abc123\nboom \u2028.",
          },
        },
        502,
      ),
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });

    const error = await transport
      .open(
        { candidateName: null, greeting: "ignored", asksReady: false },
        { signal: new AbortController().signal },
      )
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ComposedTransportError);
    const failure = error as ComposedTransportError;
    expect(failure.code).toBe("provider_failed");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("[url]");
    expect(failure.message).toContain("key=[redacted]");
    expect(failure.message).not.toContain("secret-token");
    expect(failure.message).not.toContain("abc123");
    expect(failure.message).not.toContain("\n");
    expect(failure.message).toMatch(/^[\x20-\x7e]*$/);
    expect(failure.message.length).toBeLessThanOrEqual(300);

    await transport.dispose();
  });

  it("keeps the SSE bridge when the server says stream and never records", async () => {
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const { session, source } = await beginCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );

    expect(source.url).toBe("/api/v1/interviews/composed-generation/gen-1/asr/stream");
    expect(FakeMediaRecorder.instances).toHaveLength(0);

    await session.stop();
    await transport.dispose();
  });

  it("records one batch window and uploads it on finalize without opening the bridge", async () => {
    const uploaded: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploaded.push(bodyOf(init));
      return json({ text: "  The project shipped on time.  " });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const captions = vi.fn();
    const handlers = captureHandlers({ onCaption: captions });
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    expect(FakeEventSource.instances).toHaveLength(0);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    const recorder = FakeMediaRecorder.instances[0]!;
    expect(recorder.start).toHaveBeenCalledTimes(1);

    recorder.emit(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }));
    const first = await session.finalize({ signal: controller.signal });

    expect(first).toEqual({
      text: "The project shipped on time.",
      itemId: expect.any(String),
    });
    expect(captions).not.toHaveBeenCalled();
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.mimeType).toBe("audio/webm");
    expect(typeof uploaded[0]!.audioBase64).toBe("string");

    const second = await session.finalize({ signal: controller.signal });
    expect(second).toBeNull();
    expect(uploaded).toHaveLength(1);

    await session.stop();
    await transport.dispose();
  });

  it("discards the batch window on stop without uploading", async () => {
    let batches = 0;
    route(isBatch, () => {
      batches += 1;
      return json({ text: "late words" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([9, 9, 9])], { type: "audio/webm" }),
    );
    await session.stop();

    expect(batches).toBe(0);
    await expect(session.finalize({ signal: controller.signal })).resolves.toBeNull();
    expect(batches).toBe(0);
    expect(handlers.onCaption).not.toHaveBeenCalled();
    expect(handlers.onError).not.toHaveBeenCalled();

    await transport.dispose();
  });

  it("drops a batch window recorded while the relay is inactive", async () => {
    let batches = 0;
    route(isBatch, () => {
      batches += 1;
      return json({ text: "interviewer echo" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = false;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([5, 5, 5])], { type: "audio/webm" }),
    );
    const idle = await session.finalize({ signal: controller.signal });

    expect(idle).toBeNull();
    expect(batches).toBe(0);

    active = true;
    await session.stop();
    await transport.dispose();
  });

  it("keeps only batch windows that were active for the whole recording span", async () => {
    const uploads: string[] = [];
    route(isBatch, (_url, init) => {
      uploads.push(String(bodyOf(init).audioBase64));
      return json({ text: "" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal);
    // Emit on the generation that is currently recording: a dropped window
    // closes its recorder and the next window comes from a fresh one.
    const emit = (byte: number): void => {
      const current =
        FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
      current.stopBlob = null;
      current.emit(new Blob([new Uint8Array([byte])], { type: "audio/webm" }));
    };

    emit(1); // window starts active
    active = false; // interviewer audio begins
    emit(2); // window ends inactive
    active = true; // playback finishes before the next chunk arrives
    emit(3); // this window overlapped playback
    emit(4); // unaffected window

    const result = await session.finalize({ signal: controller.signal });
    expect(result).toBeNull();
    expect(uploads).toHaveLength(2);
    // The two generations are uploaded separately, each starting with its own
    // container initialisation data instead of being concatenated into one
    // Blob. Window 3 was dropped, and window 4 opens the second generation.
    expect(uploads[0]).toBe(
      toBase64(
        new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01]).buffer,
      ),
    );
    expect(uploads[1]).toBe(
      toBase64(
        new Uint8Array(
          concatBytes([
            FakeMediaRecorder.instances[1]!.header,
            byte(0x04),
          ]),
        ).buffer,
      ),
    );

    await session.stop();
    await transport.dispose();
  });

  it("starts the upload with initialisation data when the first window is dropped", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = false; // the interviewer is speaking when capture starts
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal);
    const firstGeneration = FakeMediaRecorder.instances[0]!;
    firstGeneration.stopBlob = null;
    const emit = (byte: number): void => {
      const generation = FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
      generation.stopBlob = null;
      generation.emit(new Blob([new Uint8Array([byte])], { type: "audio/webm" }));
    };

    emit(0x11); // interviewer window, no trustworthy start sample
    active = true; // the answer begins
    emit(0x22); // closes the playback window; the answer resumes mid-window
    emit(0x33); // first window of the fresh generation

    const result = await session.finalize({ signal: controller.signal });

    expect(result).toBeNull();
    expect(uploads).toHaveLength(1);
    const uploaded = uploadedBytes(uploads[0]!);
    const answerGeneration =
      FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
    // The header of the generation that owns the answer is the first thing the
    // provider sees, not the retained fragment of the discarded first window.
    expect(Array.from(uploaded)).toEqual(
      Array.from(concatBytes([answerGeneration.header, byte(0x33)])),
    );
    expect(indexOfBytes(uploaded, byte(0x11))).toBe(-1);
    expect(indexOfBytes(uploaded, byte(0x22))).toBe(-1);

    await session.stop();
    await transport.dispose();
  });

  it("keeps the sequence decodable when a later window is dropped", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal);
    const firstGeneration = FakeMediaRecorder.instances[0]!;
    firstGeneration.stopBlob = null;
    const emit = (byte: number): void => {
      const generation = FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
      generation.stopBlob = null;
      generation.emit(new Blob([new Uint8Array([byte])], { type: "audio/webm" }));
    };

    emit(0x11); // the answer, header-first
    active = false;
    emit(0x22); // window ends inactive: dropped without rolling
    active = true;
    emit(0x33); // window starts inactive: dropped, and the recorder rolls
    emit(0x44); // the answer resumes header-first in a fresh generation

    const result = await session.finalize({ signal: controller.signal });

    expect(result).toBeNull();
    expect(uploads).toHaveLength(2);
    // Every upload is one complete header-first generation, and the dropped
    // bytes are not carried into either one.
    const firstUploaded = uploadedBytes(uploads[0]!);
    const secondUploaded = uploadedBytes(uploads[1]!);
    const answerGeneration =
      FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
    expect(Array.from(firstUploaded)).toEqual(
      Array.from(concatBytes([firstGeneration.header, byte(0x11)])),
    );
    expect(Array.from(secondUploaded)).toEqual(
      Array.from(concatBytes([answerGeneration.header, byte(0x44)])),
    );
    expect(indexOfBytes(firstUploaded, answerGeneration.header)).toBe(-1);
    expect(indexOfBytes(secondUploaded, firstGeneration.header)).toBe(-1);
    expect(indexOfBytes(firstUploaded, byte(0x22))).toBe(-1);
    expect(indexOfBytes(secondUploaded, byte(0x33))).toBe(-1);

    await session.stop();
    await transport.dispose();
  });

  it("uploads one recorder generation per request when the gate reopens mid-answer", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    const transcripts = ["  First half.  ", "  Second half.  "];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: transcripts[uploads.length - 1] ?? "" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal);
    const emitOnCurrent = (value: number): void => {
      const generation =
        FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
      generation.stopBlob = null;
      generation.emit(new Blob([new Uint8Array([value])], { type: "audio/webm" }));
    };

    emitOnCurrent(0x11); // the answer begins on the first recorder
    active = false; // interviewer playback closes the gate mid-answer
    emitOnCurrent(0x22); // dropped window, no roll while the gate is closed
    active = true; // playback ends and the answer continues
    emitOnCurrent(0x33); // dropped window rolls the recorder
    emitOnCurrent(0x44); // first retained window of the second generation

    const result = await session.finalize({ signal: controller.signal });

    expect(result).toEqual({
      text: "First half. Second half.",
      itemId: expect.any(String),
    });
    expect(uploads).toHaveLength(2);
    const first = uploadedBytes(uploads[0]!);
    const second = uploadedBytes(uploads[1]!);
    const firstGeneration = FakeMediaRecorder.instances[0]!;
    const secondGeneration = FakeMediaRecorder.instances[1]!;
    expect(Array.from(first)).toEqual(
      Array.from(concatBytes([firstGeneration.header, byte(0x11)])),
    );
    expect(Array.from(second)).toEqual(
      Array.from(concatBytes([secondGeneration.header, byte(0x44)])),
    );
    // No upload carries two container streams: the speech after the gap is a
    // request of its own instead of trailing the first generation's header.
    expect(indexOfBytes(first, secondGeneration.header)).toBe(-1);
    expect(indexOfBytes(second, firstGeneration.header)).toBe(-1);

    await session.stop();
    await transport.dispose();
  });

  it("reports a lost recorder at mute instead of uploading the bytes before the gap", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "Only the words before the gap." });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const errors: unknown[] = [];
    const handlers = captureHandlers({
      isRelayActive: () => active,
      onError: (cause) => {
        errors.push(cause);
      },
    });
    const session = await beginBatchCapture(transport, handlers, controller.signal);
    const first = FakeMediaRecorder.instances[0]!;
    // The first window is the candidate's, header-first.
    first.stopBlob = null;
    first.emit(new Blob([new Uint8Array([0x11])], { type: "audio/webm" }));

    active = false;
    first.emit(new Blob([new Uint8Array([0x22])], { type: "audio/webm" }));
    // The gate reopens and this window is ineligible, so the generation is
    // rolled; its replacement cannot start. Nothing records from here on.
    active = true;
    FakeMediaRecorder.failNextStart = true;
    first.emit(new Blob([new Uint8Array([0x33])], { type: "audio/webm" }));

    // The candidate speaks and mutes before the 250 ms gate sample can retry,
    // so the bytes retained so far are only the start of the answer.
    const result = await session.finalize({ signal: controller.signal });

    // Nothing is uploaded and nothing is returned: a truncated answer is never
    // presented as complete, and the failure is not silent.
    expect(result).toBeNull();
    expect(uploads).toHaveLength(0);
    expect(errors).toHaveLength(1);
    const failure = errors[0] as { code?: string; message?: string; retryable?: boolean };
    expect(failure.code).toBe("capture_failed");
    expect(failure.message).toBe(
      "Recording stopped before your answer finished. Turn the microphone back on and answer again.",
    );
    expect(failure.retryable).toBe(true);
    expect(handlers.onCaption).not.toHaveBeenCalled();
    expect(fakeTrack.stop).toHaveBeenCalled();

    // The adapter drops the dead handle, so the microphone can start again.
    const restarted = await transport.startCapture(captureHandlers(), {
      signal: controller.signal,
    });
    await restarted.stop();
    await transport.dispose();
  });

  it("does not upload a take whose recorder recovered after a gap", async () => {
    vi.useFakeTimers();
    const uploads: Array<Record<string, unknown>> = [];
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    try {
      route(isConfig, () => json({ mode: "batch", providerName: "test" }));
      route(isBatch, (_url, init) => {
        uploads.push(bodyOf(init));
        return json({ text: "The answer, with a hole." });
      });
      let active = true;
      const handlers = captureHandlers({ isRelayActive: () => active });
      const session = await transport.startCapture(handlers, {
        signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(0);
      const first = FakeMediaRecorder.instances[0]!;
      first.stopBlob = null;
      first.emit(new Blob([new Uint8Array([0x11])], { type: "audio/webm" }));
      active = false;
      first.emit(new Blob([new Uint8Array([0x22])], { type: "audio/webm" }));
      active = true;
      FakeMediaRecorder.failNextStart = true;
      first.emit(new Blob([new Uint8Array([0x33])], { type: "audio/webm" }));

      // The 250 ms gate sample does start a replacement, so recording resumes;
      // the audio spoken while it was down was never captured, though.
      await vi.advanceTimersByTimeAsync(250);
      expect(FakeMediaRecorder.instances).toHaveLength(3);

      const result = await session.finalize({ signal: controller.signal });

      // A recovered recorder does not repair the hole: the take is refused
      // rather than uploaded as one continuous answer.
      expect(result).toBeNull();
      expect(uploads).toHaveLength(0);
      expect(handlers.onError).toHaveBeenCalledTimes(1);
      expect(handlers.onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "capture_failed", retryable: true }),
      );
    } finally {
      vi.useRealTimers();
      await transport.dispose();
    }
  });

  it("returns the trailing batch recording when muting stops capture", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "  Last words.  " });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const captions = vi.fn();
    const handlers = captureHandlers({
      isRelayActive: () => active,
      onCaption: captions,
    });
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    // The adapter invalidates the relay for this generation before calling
    // finalize on mute. The audio was recorded while the mic was live.
    active = false;
    const result = await session.finalize({ signal: controller.signal });

    expect(result).toEqual({
      text: "Last words.",
      itemId: expect.any(String),
    });
    expect(uploads).toHaveLength(1);
    expect(captions).not.toHaveBeenCalled();

    await session.stop();
    await transport.dispose();
  });

  it("pins the timeslice: keeps an answer that starts after playback ends in a window that began during it", async () => {
    // The reviewer's case. Playback covers the start of a recorder window and
    // ends just after the boundary; the candidate answers and mutes before the
    // next boundary. At a 1 s window the whole recording was flagged
    // contaminated and dropped, and finalize reported silence. With short
    // slices only the playback-contaminated slice is lost; the answer that
    // follows is kept.
    FakeMediaRecorder.flushOnTimeslice = true;
    vi.useFakeTimers();
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    try {
      const uploads: Array<Record<string, unknown>> = [];
      route(isConfig, () => json({ mode: "batch", providerName: "test" }));
      route(isBatch, (_url, init) => {
        uploads.push(bodyOf(init));
        return json({ text: "  Because we shipped the migration.  " });
      });
      let active = false;
      const session = await transport.startCapture(
        captureHandlers({ isRelayActive: () => active }),
        { signal: controller.signal },
      );
      // The 0 ms probe observes the interviewer still holding the floor.
      await vi.advanceTimersByTimeAsync(0);
      const recorder = FakeMediaRecorder.instances[0]!;
      expect(recorder.start).toHaveBeenCalledWith(100);

      await vi.advanceTimersByTimeAsync(90); // playback owns the window start
      active = true; // playback ends; the candidate starts answering
      await vi.advanceTimersByTimeAsync(400); // short flushes arrive while live
      active = false; // mute; the adapter closes the gate before finalize

      const result = await session.finalize({ signal: controller.signal });

      expect(result).toEqual({
        text: "Because we shipped the migration.",
        itemId: expect.any(String),
      });
      expect(uploads).toHaveLength(1);
    } finally {
      FakeMediaRecorder.flushOnTimeslice = false;
      vi.useRealTimers();
      await transport.dispose();
    }
  });

  it("keeps a short answer muted before the first clean chunk boundary", async () => {
    FakeMediaRecorder.flushOnTimeslice = true;
    vi.useFakeTimers();
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    try {
      const uploads: Array<Record<string, unknown>> = [];
      route(isConfig, () => json({ mode: "batch", providerName: "test" }));
      route(isBatch, (_url, init) => {
        uploads.push(bodyOf(init));
        return json({ text: "  Short answer.  " });
      });
      let active = false;
      const session = await transport.startCapture(
        captureHandlers({ isRelayActive: () => active }),
        { signal: controller.signal },
      );
      // The probe observes the interviewer still holding the floor.
      await vi.advanceTimersByTimeAsync(0);
      const first = FakeMediaRecorder.instances[0]!;
      expect(first.start).toHaveBeenCalledWith(100);

      await vi.advanceTimersByTimeAsync(40); // playback owns the slice start
      active = true; // playback ends and the short answer starts
      await vi.advanceTimersByTimeAsync(50); // gate sampled: recorder rolls
      expect(FakeMediaRecorder.instances).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(20); // answer continues
      active = false; // mute inside the first 100 ms slice

      const result = await session.finalize({ signal: controller.signal });

      // The answer never reached a chunk boundary, but the rolled generation
      // recorded it from a clean start instead of dropping the whole slice.
      expect(result).toEqual({
        text: "Short answer.",
        itemId: expect.any(String),
      });
      expect(uploads).toHaveLength(1);
    } finally {
      FakeMediaRecorder.flushOnTimeslice = false;
      vi.useRealTimers();
      await transport.dispose();
    }
  });

  it("fails a refused batch upload explicitly with a retryable microphone error", async () => {
    route(isBatch, () =>
      json({ error: { code: "provider_failed", message: "The upstream ASR broke." } }, 502),
    );
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([7, 7, 7])], { type: "audio/webm" }),
    );

    await expect(session.finalize({ signal: controller.signal })).rejects.toMatchObject({
      name: "ComposedTransportError",
      code: "mic_failed",
      message: "Voice input could not be transcribed. Try again.",
      retryable: true,
    });
    expect(handlers.onCaption).not.toHaveBeenCalled();

    await session.stop();
    await transport.dispose();
  });

  it("re-uploads the recorded batch window after a failed upload", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      if (uploads.length === 1) {
        return json(
          { error: { code: "provider_failed", message: "The upstream ASR broke." } },
          502,
        );
      }
      return json({ text: "  The words survived.  " });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const session = await beginBatchCapture(transport, handlers, controller.signal);

    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    );

    await expect(session.finalize({ signal: controller.signal })).rejects.toMatchObject({
      name: "ComposedTransportError",
      code: "mic_failed",
      retryable: true,
    });
    expect(uploads).toHaveLength(1);

    const retried = await session.finalize({ signal: controller.signal });
    expect(retried).toEqual({
      text: "The words survived.",
      itemId: expect.any(String),
    });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]!.audioBase64).toBe(uploads[0]!.audioBase64);

    await expect(session.finalize({ signal: controller.signal })).resolves.toBeNull();
    expect(uploads).toHaveLength(2);

    await session.stop();
    await transport.dispose();
  });

  it("consumes 422 no_speech as silence but keeps other 422 refusals retryable", async () => {
    let batches = 0;
    let response = json(
      { error: { code: "no_speech", message: "No speech was recognised." } },
      422,
    );
    route(isBatch, () => {
      batches += 1;
      return response;
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();

    const silent = await beginBatchCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([3, 3, 3])], { type: "audio/webm" }),
    );

    await expect(silent.finalize({ signal: controller.signal })).resolves.toBeNull();
    // Silence is consumed: a Retry must not re-send the same silent audio.
    await expect(silent.finalize({ signal: controller.signal })).resolves.toBeNull();
    expect(batches).toBe(1);
    await silent.stop();

    // A 422 with any other code is still a retryable microphone failure.
    response = json(
      { error: { code: "provider_rejected", message: "Try again." } },
      422,
    );
    const refused = await beginBatchCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    FakeMediaRecorder.instances[1]!.emit(
      new Blob([new Uint8Array([4, 4, 4])], { type: "audio/webm" }),
    );
    await expect(refused.finalize({ signal: controller.signal })).rejects.toMatchObject({
      code: "mic_failed",
      message: "Voice input could not be transcribed. Try again.",
      retryable: true,
    });
    expect(batches).toBe(2);

    await refused.stop();
    await transport.dispose();
  });

  it("keeps the answer spoken and muted before the first recorder tick", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "  First words.  " });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    // The adapter's relay gate reads inactive until it activates the capture
    // generation, which happens only after startCapture() resolves.
    let activated = false;
    let speaking = false;
    const handlers = captureHandlers({
      isRelayActive: () => activated && !speaking,
    });
    const session = await beginBatchCapture(
      transport,
      handlers,
      controller.signal,
      () => {
        activated = true;
      },
    );

    // The candidate speaks and mutes before the recorder's first window ends,
    // so no dataavailable callback ever sampled an active window boundary.
    speaking = true;
    const result = await session.finalize({ signal: controller.signal });

    expect(result).toEqual({ text: "First words.", itemId: expect.any(String) });
    expect(uploads).toHaveLength(1);

    await session.stop();
    await transport.dispose();
  });

  it("drops a first batch window that was never active", async () => {
    let uploads = 0;
    route(isBatch, () => {
      uploads += 1;
      return json({ text: "interviewer echo" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let activated = false;
    // Activation alone does not make the relay eligible: the interviewer holds
    // the gate closed for this window's whole life.
    let speaking = true;
    const handlers = captureHandlers({
      isRelayActive: () => activated && !speaking,
    });
    const session = await beginBatchCapture(
      transport,
      handlers,
      controller.signal,
      () => {
        activated = true;
      },
    );

    speaking = false; // playback ends, then the candidate mutes
    const result = await session.finalize({ signal: controller.signal });

    expect(result).toBeNull();
    expect(uploads).toBe(0);

    await session.stop();
    await transport.dispose();
  });

  it("returns a shared batch transcript to only one finalize caller", async () => {
    const gate = deferred<Response>();
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return gate.promise;
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const session = await beginBatchCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }),
    );

    // The hook can flush the buffered voice and mute while that flush is still
    // waiting on the upload; both calls finalize the same session.
    const flush = session.finalize({ signal: controller.signal });
    const mute = session.finalize({ signal: controller.signal });
    gate.resolve(json({ text: "  Only once.  " }));

    const results = await Promise.all([flush, mute]);
    expect(results.filter((line) => line !== null)).toHaveLength(1);
    expect(results.find((line) => line !== null)).toEqual({
      text: "Only once.",
      itemId: expect.any(String),
    });
    expect(uploads).toHaveLength(1);

    await session.stop();
    await transport.dispose();
  });

  it("releases capture when the recorder never reports its final chunk", async () => {
    route(isBatch, () => json({ text: "The words before the stall." }));
    const transport = createPlannerComposedTransport({
      generationId: "gen-1",
      batchStopTimeoutMs: 20,
    });
    const controller = new AbortController();
    const session = await beginBatchCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit(new Blob([new Uint8Array([4, 5, 6])], { type: "audio/webm" }));
    // A recorder whose stop event never fires (a suspended tab, a detached
    // device) must not hold finalize or the microphone forever.
    recorder.stop = vi.fn(() => {
      recorder.state = "inactive";
    });

    const result = await session.finalize({ signal: controller.signal });

    expect(result).toEqual({
      text: "The words before the stall.",
      itemId: expect.any(String),
    });
    expect(fakeTrack.stop).toHaveBeenCalled();

    await session.stop();
    await transport.dispose();
  });

  it("keeps an in-flight upload when stop races the finalize", async () => {
    const uploads: Array<Record<string, unknown>> = [];
    route(isBatch, (_url, init) => {
      uploads.push(bodyOf(init));
      return json({ text: "  The answer survives.  " });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const session = await beginBatchCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    FakeMediaRecorder.instances[0]!.emit(
      new Blob([new Uint8Array([7, 8, 9])], { type: "audio/webm" }),
    );

    // Completion stops capture while the mute's flush is still finalizing.
    const finalize = session.finalize({ signal: controller.signal });
    const stop = session.stop();

    await expect(finalize).resolves.toEqual({
      text: "The answer survives.",
      itemId: expect.any(String),
    });
    await stop;
    expect(uploads).toHaveLength(1);

    await transport.dispose();
  });

  it("posts nothing when capture is stopped before finalize", async () => {
    let deletes = 0;
    route(isDelete, () => {
      deletes += 1;
      return json({ ok: true });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const started = await beginCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    started.source.emit({ type: "partial", text: "Not an answer." });

    // stopCapture() releases provider capture and posts no audio; a finalize
    // that follows must not upload the buffered words either. One DELETE is
    // expected: closing the provider session frees the server's stream slot.
    await started.session.stop();
    await expect(
      started.session.finalize({ signal: controller.signal }),
    ).resolves.toBeNull();
    expect(deletes).toBe(1);

    await transport.dispose();
  });

  it("returns a shared stream transcript to only one finalize caller", async () => {
    const gate = deferred<void>();
    let source: FakeEventSource | null = null;
    route(isDelete, async () => {
      source?.emit({ type: "transcript", text: "The streamed answer." });
      source?.emit({ type: "final", decisive: true });
      await gate.promise;
      return json({ ok: true });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const started = await beginCapture(
      transport,
      captureHandlers(),
      controller.signal,
    );
    source = started.source;
    source.emit({ type: "partial", text: "The streamed" });

    // A flushSpoken() and the mute that follows it can overlap.
    const flush = started.session.finalize({ signal: controller.signal });
    const mute = started.session.finalize({ signal: controller.signal });
    gate.resolve();

    const results = await Promise.all([flush, mute]);
    expect(results.filter((line) => line !== null)).toHaveLength(1);
    expect(results.find((line) => line !== null)).toEqual({
      text: "The streamed answer.",
      itemId: expect.any(String),
    });

    await started.session.stop();
    await transport.dispose();
  });

  it("disposes the capture and playback resources once, idempotently", async () => {
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const { source, context } = await beginCapture(transport, handlers, controller.signal);

    await Promise.all([transport.dispose(), transport.dispose()]);
    await transport.dispose();

    expect(source.close).toHaveBeenCalledTimes(1);
    expect(fakeTrack.stop).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
    await expect(
      transport.submitTurn(
        { text: "too late", source: "typed", idempotencyKey: "key-1" },
        { signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ code: "disposed" });
  });

  it("reports the config from a successful turn to the result observer", async () => {
    const config = {
      purpose: "practice",
      jobRole: "Engineer",
      jobDescription: "Build",
      strictness: "balanced",
      category: "technical",
    };
    let turnCalls = 0;
    route(isTurn, () => {
      turnCalls += 1;
      if (turnCalls === 1) {
        return json({
          result: {
            reply: "Welcome. Tell me about yourself.",
            missingFields: [],
            config: null,
            ready: false,
          },
        });
      }
      return json({
        result: {
          reply: "The plan is ready.",
          missingFields: [],
          config,
          ready: true,
        },
      });
    });
    const onResult = vi.fn();
    const transport = createPlannerComposedTransport({
      generationId: "gen-1",
      onResult,
    });
    const signal = new AbortController().signal;

    const opening = await transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal },
    );
    expect(opening.utterances).toHaveLength(1);
    expect(onResult).not.toHaveBeenCalled();

    const reply = await transport.submitTurn(
      { text: "I led a team.", source: "typed", idempotencyKey: "key-1" },
      { signal },
    );

    expect(reply.endCall).toBe(true);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({ config, ready: true }),
    );

    await transport.dispose();
  });

  it("reports once per server turn and not after a failed turn", async () => {
    const replies = [
      { reply: "Opening", missingFields: [], config: null, ready: false },
      { reply: "First reply.", missingFields: [], config: null, ready: false },
      { reply: "Second reply.", missingFields: [], config: null, ready: false },
    ];
    let calls = 0;
    route(isTurn, () => {
      calls += 1;
      if (calls <= replies.length) return json({ result: replies[calls - 1] });
      return json({ error: { code: "provider_failed", message: "No provider." } }, 502);
    });
    const onResult = vi.fn();
    const transport = createPlannerComposedTransport({
      generationId: "gen-1",
      onResult,
    });
    const signal = new AbortController().signal;

    await transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal },
    );
    await transport.submitTurn(
      { text: "First answer.", source: "typed", idempotencyKey: "key-1" },
      { signal },
    );
    await transport.submitTurn(
      { text: "Second answer.", source: "typed", idempotencyKey: "key-2" },
      { signal },
    );
    expect(onResult).toHaveBeenCalledTimes(2);

    await expect(
      transport.submitTurn(
        { text: "Failed answer.", source: "typed", idempotencyKey: "key-3" },
        { signal },
      ),
    ).rejects.toBeInstanceOf(ComposedTransportError);
    expect(onResult).toHaveBeenCalledTimes(2);

    // A replayed key returns the cached reply; it is not a second turn.
    await transport.submitTurn(
      { text: "Second answer.", source: "typed", idempotencyKey: "key-2" },
      { signal },
    );
    expect(onResult).toHaveBeenCalledTimes(2);
    expect(calls).toBe(4);

    await transport.dispose();
  });

  it("still speaks the reply when the result observer throws", async () => {
    const order: string[] = [];
    route(isTurn, () =>
      json({
        result: {
          reply: "A real reply.",
          missingFields: [],
          config: null,
          ready: false,
        },
      }),
    );
    route(
      (url) => url.endsWith("/tts/stream"),
      () => {
        order.push("speak");
        return json(
          { error: { code: "stream_unsupported", message: "Streaming is unavailable." } },
          409,
        );
      },
    );
    route((url) => url.endsWith("/tts"), () => unaryAudio());
    const onResult = vi.fn(() => {
      order.push("result");
      throw new Error("observer failed");
    });
    const transport = createPlannerComposedTransport({
      generationId: "gen-1",
      onResult,
    });
    const signal = new AbortController().signal;

    const reply = await transport.submitTurn(
      { text: "I led a team.", source: "typed", idempotencyKey: "key-1" },
      { signal },
    );

    expect(onResult).toHaveBeenCalledTimes(1);
    await transport.speak(reply.utterances[0]!, { signal });

    expect(order).toEqual(["result", "speak"]);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0]!.play).toHaveBeenCalledTimes(1);

    await transport.dispose();
  });

  it("resolves a deferred generation id exactly once for the first open", async () => {
    const urls: string[] = [];
    route(isTurn, (url) => {
      urls.push(url);
      return json({
        result: { reply: "Hello.", missingFields: [], config: null, ready: false },
      });
    });
    const resolveGenerationId = vi.fn(async () => "gen-2");
    const transport = createPlannerComposedTransport({
      generationId: resolveGenerationId,
    });
    const signal = new AbortController().signal;

    await transport.open(
      { candidateName: null, greeting: "ignored", asksReady: false },
      { signal },
    );
    await transport.submitTurn(
      { text: "I led a team.", source: "typed", idempotencyKey: "key-1" },
      { signal },
    );

    expect(resolveGenerationId).toHaveBeenCalledTimes(1);
    expect(urls).toEqual([
      "/api/v1/interviews/composed-generation/gen-2/turn",
      "/api/v1/interviews/composed-generation/gen-2/turn",
    ]);

    await transport.dispose();
  });

  it("drops a batch window whose ends are active but whose middle overlaps playback", async () => {
    const uploads: string[] = [];
    route(isBatch, (_url, init) => {
      uploads.push(String(bodyOf(init).audioBase64));
      return json({ text: "" });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    let active = true;
    const handlers = captureHandlers({ isRelayActive: () => active });
    const session = await beginBatchCapture(transport, handlers, controller.signal, () => {
      active = true;
    });
    const emit = (byte: number): void => {
      const current =
        FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!;
      current.stopBlob = null;
      current.emit(new Blob([new Uint8Array([byte])], { type: "audio/webm" }));
    };

    emit(1); // a fully eligible window
    active = false; // playback starts after the window opened
    await new Promise((resolve) => setTimeout(resolve, 300));
    active = true; // and ends before the next chunk boundary
    emit(2); // both ends active, but this window overlapped playback
    // Dropping the window rolled the recorder; the replacement must not flush
    // a fake trailing chunk at finalize.
    FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1]!.stopBlob = null;

    const result = await session.finalize({ signal: controller.signal });

    expect(result).toBeNull();
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toBe(
      toBase64(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x01]).buffer),
    );

    await session.stop();
    await transport.dispose();
  });

  it("restarts stream capture after finalize and after stop without capture_busy", async () => {
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const first = await beginCapture(transport, handlers, controller.signal);
    first.source.emit({ type: "partial", text: "I led a team" });

    const line = await first.session.finalize({ signal: controller.signal });
    expect(line).toEqual({ text: "I led a team", itemId: expect.any(String) });
    expect(first.source.closed).toBe(true);
    expect(fakeTrack.stop).toHaveBeenCalled();

    const pending = transport.startCapture(handlers, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    const secondSource = FakeEventSource.instances[1]!;
    secondSource.emit({ type: "ready", streamId: "stream-2" });
    const second = await pending;
    expect(secondSource).not.toBe(first.source);

    secondSource.emit({ type: "partial", text: "We shipped it" });
    await second.stop();
    expect(secondSource.closed).toBe(true);

    const pendingThird = transport.startCapture(handlers, { signal: controller.signal });
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(3));
    const thirdSource = FakeEventSource.instances[2]!;
    thirdSource.emit({ type: "ready", streamId: "stream-3" });
    const third = await pendingThird;
    await third.stop();
    await third.stop();

    expect(thirdSource.closed).toBe(true);
    await transport.dispose();
  });

  it("restarts batch capture after finalize and after stop without capture_busy", async () => {
    let uploads = 0;
    route(isBatch, () => {
      uploads += 1;
      return json({ text: "Recorded answer." });
    });
    const transport = createPlannerComposedTransport({ generationId: "gen-1" });
    const controller = new AbortController();
    const handlers = captureHandlers();
    const first = await beginBatchCapture(transport, handlers, controller.signal);
    const firstRecorder = FakeMediaRecorder.instances[0]!;
    firstRecorder.emit(new Blob([new Uint8Array([1])], { type: "audio/webm" }));

    const firstLine = await first.finalize({ signal: controller.signal });
    expect(firstLine).toEqual({ text: "Recorded answer.", itemId: expect.any(String) });
    expect(firstRecorder.stop).toHaveBeenCalled();
    expect(firstRecorder.state).toBe("inactive");
    expect(fakeTrack.stop).toHaveBeenCalled();

    const second = await beginBatchCapture(transport, handlers, controller.signal);
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    const secondRecorder = FakeMediaRecorder.instances[1]!;
    secondRecorder.emit(new Blob([new Uint8Array([2])], { type: "audio/webm" }));

    const secondLine = await second.finalize({ signal: controller.signal });
    expect(secondLine).toEqual({ text: "Recorded answer.", itemId: expect.any(String) });
    expect(uploads).toBe(2);

    await second.stop();
    await second.stop();
    await transport.dispose();
  });
});
