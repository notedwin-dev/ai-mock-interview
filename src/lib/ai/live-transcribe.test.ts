import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AsrRoute } from "./asr";
import { openLiveTranscription } from "./live-transcribe";

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readonly url: string;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();
  readyState = FakeSocket.OPEN;

  constructor(url: string) {
    this.url = url;
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, callback: (event?: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emit(type: string, payload?: unknown): void {
    for (const callback of this.listeners.get(type) ?? []) callback(payload);
  }
}

const route: AsrRoute = {
  providerName: "google",
  providerType: "preset",
  baseUrl: "https://generativelanguage.googleapis.com",
  modelId: "gemini-3.5-transcribe-live",
  apiKey: "sk-test-key",
};

describe("openLiveTranscription", () => {
  const original = globalThis.WebSocket;

  beforeEach(() => {
    FakeSocket.instances = [];
    (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
  });

  afterEach(() => {
    (globalThis as { WebSocket: unknown }).WebSocket = original;
  });

  it("uses the documented WS endpoint and patient, language-neutral setup", async () => {
    const partials: string[] = [];
    const session = openLiveTranscription(route, {
      onPartial: (text) => partials.push(text),
      onTranscript: () => undefined,
      onError: () => undefined,
      onClose: () => undefined,
    });
    const socket = FakeSocket.instances[0]!;
    expect(socket.url).toContain(
      "GenerativeService.BidiGenerateContent?key=sk-test-key",
    );
    expect(socket.url).not.toContain("GenerativeService/BidiGenerateContent");

    socket.emit("open");
    const setup = JSON.parse(socket.sent[0]!) as {
      setup: { model: string; realtimeInputConfig: unknown; inputAudioTranscription: unknown };
    };
    expect(setup.setup.model).toBe("models/gemini-3.5-transcribe-live");
    expect(setup.setup.realtimeInputConfig).toEqual({
      automaticActivityDetection: {
        endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
        silenceDurationMs: 2000,
      },
    });
    expect(setup.setup.inputAudioTranscription).toEqual({ mode: "SMART" });
    expect(JSON.stringify(setup)).not.toContain("language");

    // Interim hypotheses stream live, separately from the final transcript.
    socket.emit("message", {
      data: JSON.stringify({ serverContent: { interimInputTranscription: { text: "Frontend" } } }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(partials).toEqual(["Frontend"]);
    session.close();
  });

  it("announces setupComplete from Blob/ArrayBuffer frames (Node 22 WebSocket)", async () => {
    const onReady = vi.fn();
    const partials: string[] = [];
    const session = openLiveTranscription(route, {
      onReady,
      onPartial: (text) => partials.push(text),
      onTranscript: () => undefined,
      onError: () => undefined,
      onClose: () => undefined,
    });
    const socket = FakeSocket.instances[0]!;
    socket.emit("open");

    // Node's built-in WebSocket does NOT deliver text frames as strings.
    socket.emit("message", { data: new Blob([JSON.stringify({ setupComplete: {} })]) });
    socket.emit("message", {
      data: new TextEncoder().encode(
        JSON.stringify({ serverContent: { interimInputTranscription: { text: "Frontend" } } }),
      ).buffer,
    });
    // Let the ordered async frame processing settle.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(session.ready).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(partials).toEqual(["Frontend"]);
    session.close();
  });

  it("ignores frames that finish decoding after close()", async () => {
    const onReady = vi.fn();
    const partials: string[] = [];
    const session = openLiveTranscription(route, {
      onReady,
      onPartial: (text) => partials.push(text),
      onTranscript: () => undefined,
      onError: () => undefined,
      onClose: () => undefined,
    });
    const socket = FakeSocket.instances[0]!;

    // A Blob frame whose decode is still pending when the session is closed.
    const frame = new Blob([JSON.stringify({ setupComplete: {} })]);
    let release!: () => void;
    const decoding = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(frame, "text").mockImplementation(async () => {
      await decoding;
      return JSON.stringify({ setupComplete: {} });
    });
    socket.emit("message", { data: frame });
    await new Promise<void>((resolve) => setImmediate(resolve));

    session.close();
    release();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onReady).not.toHaveBeenCalled();
    expect(partials).toEqual([]);
    expect(session.ready).toBe(false);
  });

  it("reports the input utterance boundary from finished or turnComplete", async () => {
    const onFinal = vi.fn();
    const session = openLiveTranscription(route, {
      onTranscript: () => undefined,
      onFinal,
      onError: () => undefined,
      onClose: () => undefined,
    });
    const socket = FakeSocket.instances[0]!;
    socket.emit("open");

    socket.emit("message", {
      data: JSON.stringify({
        serverContent: { inputTranscription: { text: "final words", finished: true } },
      }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onFinal).toHaveBeenLastCalledWith();

    socket.emit("message", {
      data: JSON.stringify({ serverContent: { turnComplete: true } }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onFinal).toHaveBeenCalledTimes(2);
    session.close();
  });

  it("reports a completion-only turn with generationComplete", async () => {
    const onFinal = vi.fn();
    const transcripts: string[] = [];
    const session = openLiveTranscription(route, {
      onTranscript: (text) => transcripts.push(text),
      onFinal,
      onError: () => undefined,
      onClose: () => undefined,
    });
    const socket = FakeSocket.instances[0]!;
    socket.emit("open");

    // Live Transcription can send the authoritative text without
    // `finished: true`, then close the turn with `generationComplete`.
    socket.emit("message", {
      data: JSON.stringify({
        serverContent: { inputTranscription: { text: "completion only" } },
      }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(transcripts).toEqual(["completion only"]);
    expect(onFinal).not.toHaveBeenCalled();

    socket.emit("message", {
      data: JSON.stringify({ serverContent: { generationComplete: true } }),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onFinal).toHaveBeenCalledTimes(1);
    session.close();
  });
});
