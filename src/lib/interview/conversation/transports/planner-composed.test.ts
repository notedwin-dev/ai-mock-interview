import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodePcm16Base64 } from "@/lib/interview/planner/audio-capture";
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
  play = vi.fn(async () => {
    queueMicrotask(() => this.onended?.());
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
  const pending = transport.startCapture(handlers, { signal });
  await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
  const source = FakeEventSource.instances[0]!;
  source.emit({ type: "ready", streamId: "stream-1" });
  const session = await pending;
  const context = FakeAudioContext.instances[FakeAudioContext.instances.length - 1]!;
  return { session, source, context };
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
});
