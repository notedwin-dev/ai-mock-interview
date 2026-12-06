import { describe, expect, it, vi } from "vitest";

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

interface FetchCall {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

interface Track {
  stop: ReturnType<typeof vi.fn>;
}

interface HarnessOptions {
  openingBody?: unknown;
  openingFailure?: { status: number; message: string };
  turnOutcomes?: Array<{ status?: number; body: unknown }>;
  playGate?: Promise<void>;
}

function createHarness(options: HarnessOptions = {}) {
  const calls: FetchCall[] = [];
  const sources: FakeEventSource[] = [];
  const tracks: Track[] = [];
  let relay: {
    onPcm: (base64: string) => void;
    isActive: () => boolean;
    stop: ReturnType<typeof vi.fn>;
  } | null = null;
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
    calls.push({ url, method, body });

    if (url.endsWith("/opening")) {
      if (options.openingFailure) {
        return json({ message: options.openingFailure.message }, options.openingFailure.status);
      }
      return json(openingBody);
    }

    if (url.endsWith("/turns")) {
      const outcome = turnOutcomes.shift();
      if (!outcome) return json({ messages: [], endCall: false });
      return json(outcome.body, outcome.status ?? 200);
    }

    if (url.endsWith("/asr/config")) {
      return json({ mode: "stream", providerName: "fake" });
    }

    if (url.includes("/asr/stream")) {
      if (method === "PUT") return new Response(null, { status: 204 });
      if (method === "DELETE") {
        const source = sources[sources.length - 1];
        queueMicrotask(() => source?.emitError());
        return json({ ok: true });
      }
      return json({ ok: true });
    }

    if (url.endsWith("/tts/stream")) return pcmResponse();

    return json({ error: { code: "not_found" } }, 404);
  }) as typeof fetch;

  const transport = createInterviewerComposedTransport({
    token: "token with space",
    fetchImpl,
    createEventSource: (url) => {
      const source = new FakeEventSource(url);
      sources.push(source);
      return source as unknown as InterviewerEventSource;
    },
    getUserMedia: async () => {
      const track: Track = { stop: vi.fn() };
      tracks.push(track);
      return {
        getTracks: () => [track],
      } as unknown as MediaStream;
    },
    startRelay: (_stream, onPcm, relayOptions) => {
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
      if (options.playGate) await options.playGate;
    },
    playAudioBase64: async (_base64, _mimeType, playback) => {
      playback.onStart();
    },
    createItemId: () => `item-${(item += 1)}`,
  });

  const signal = new AbortController().signal;

  async function openCapture(
    handlers: Partial<ComposedCaptureHandlers> = {},
  ): Promise<{ session: ComposedCaptureSession; source: FakeEventSource }> {
    const capture = transport.startCapture(
      {
        isRelayActive: handlers.isRelayActive ?? (() => true),
        onCaption: handlers.onCaption ?? (() => undefined),
        onError: handlers.onError ?? (() => undefined),
      },
      { signal },
    );
    await vi.waitFor(() => expect(sources).toHaveLength(1));
    const source = sources[0]!;
    source.emitMessage({ type: "ready", streamId: "stream-1" });
    const session = await capture;
    return { session, source };
  }

  return {
    transport,
    calls,
    sources,
    tracks,
    signal,
    openCapture,
    getRelay: () => relay,
  };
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
});
