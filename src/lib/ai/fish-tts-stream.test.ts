import { describe, expect, it, vi } from "vitest";
import { encodeMsgpack, decodeMsgpack } from "@/lib/providers/msgpack";
import { streamFishTts, splitSpeechChunks, type FishTtsSocket } from "./fish-tts-stream";
import { withFishStyle } from "./tts";

const route = {
  providerName: "fish-audio",
  providerType: "preset",
  baseUrl: "https://api.fish.audio",
  modelId: "s2-pro",
  apiKey: "test-key",
  voiceId: "voice-1",
};

class FakeSocket implements FishTtsSocket {
  readyState = 1;
  sent: Uint8Array[] = [];
  private handlers = new Map<string, (payload?: unknown) => void>();
  private opened = false;

  on(event: "open" | "message" | "error" | "close", listener: (payload?: unknown) => void): void {
    this.handlers.set(event, listener);
    if (event === "open" && !this.opened) {
      this.opened = true;
      queueMicrotask(() => listener());
    }
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
    const frame = decodeMsgpack(data);
    if (frame?.event === "stop") {
      queueMicrotask(() => {
        this.handlers.get("message")?.(encodeMsgpack({ event: "audio", audio: new Uint8Array([1, 2, 3]) }));
        this.handlers.get("message")?.(encodeMsgpack({ event: "finish", reason: "stop" }));
      });
    }
  }

  close(): void {}
  terminate(): void {}
}

/**
 * Models the `ws` handshake-abort path: closing a CONNECTING socket emits an
 * asynchronous `error` and then `close`. Like Node's EventEmitter, an `error`
 * with no listener is an uncaught exception.
 */
class ConnectingSocket implements FishTtsSocket {
  readyState = 0;
  errorHandled = false;
  private handlers = new Map<string, (payload?: unknown) => void>();

  on(event: "open" | "message" | "error" | "close", listener: (payload?: unknown) => void): void {
    this.handlers.set(event, listener);
  }

  send(): void {}

  close(): void {
    queueMicrotask(() => {
      const error = this.handlers.get("error");
      if (!error) throw new Error("unhandled WebSocket error event");
      this.errorHandled = true;
      error(new Error("WebSocket was closed before the connection was established"));
      queueMicrotask(() => this.handlers.get("close")?.());
    });
  }

  terminate(): void {
    this.close();
  }

  removeAllListeners(): void {
    this.handlers.clear();
  }
}

describe("Fish live TTS", () => {
  it("adds a warm delivery cue only on S2-family models", () => {
    expect(withFishStyle("Hello.", "s2.1-pro")).toBe(
      "[warm and conversational] Hello.",
    );
    expect(withFishStyle("Hello.", "s2-pro")).toContain("[warm and conversational]");
    expect(withFishStyle("Hello.", "s1")).toBe("Hello.");
    expect(withFishStyle("Hello.", "unknown-model")).toBe("Hello.");
  });

  it("splits sentences and long text without dropping punctuation", () => {
    expect(splitSpeechChunks("Hello there. How are you?")).toEqual([
      "Hello there.",
      "How are you?",
    ]);
    const long = "word ".repeat(60).trim();
    const chunks = splitSpeechChunks(long, 80);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join(" ").replace(/\s+/g, " ")).toBe(long);
  });

  it("preserves operator runs and dotted tokens when splitting", () => {
    // The old sentence regex consumed only the first `!` and cut the token.
    expect(splitSpeechChunks("What does !!value mean?")).toEqual([
      "What does !!value mean?",
    ]);
    // A period between word characters or digits is not a sentence boundary.
    expect(splitSpeechChunks("Use foo.bar and 3.14 today.")).toEqual([
      "Use foo.bar and 3.14 today.",
    ]);
    expect(splitSpeechChunks("Wait... What?!")).toEqual(["Wait...", "What?!"]);
    expect(splitSpeechChunks("你好。世界。")).toEqual(["你好。", "世界。"]);
  });

  it("rejects a Fish model outside the documented catalogue before opening a socket", async () => {
    const socketFactory = vi.fn(() => new FakeSocket());
    await expect(
      streamFishTts({ ...route, modelId: "s2-pro-typo" }, "Hello.", {
        onAudio: () => undefined,
        socketFactory,
      }),
    ).rejects.toMatchObject({ code: "unsupported_provider" });
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("does not create a socket for an already-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const socketFactory = vi.fn(() => new FakeSocket());
    await expect(
      streamFishTts(route, "Hello.", {
        onAudio: () => undefined,
        signal: controller.signal,
        socketFactory,
      }),
    ).rejects.toMatchObject({ code: "generation_failed" });
    expect(socketFactory).not.toHaveBeenCalled();
  });

  it("keeps an error listener until a connecting socket finishes closing", async () => {
    const socket = new ConnectingSocket();
    await expect(
      streamFishTts(route, "Hello.", {
        onAudio: () => undefined,
        timeoutMs: 5,
        socketFactory: () => socket,
      }),
    ).rejects.toMatchObject({ code: "generation_failed" });
    // Let the handshake-abort error and close events run.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(socket.errorHandled).toBe(true);
  });

  it("opens a start frame, streams text/flush pairs and forwards audio", async () => {
    const socket = new FakeSocket();
    const audio: Uint8Array[] = [];
    await streamFishTts(
      {
        providerName: "fish-audio",
        providerType: "preset",
        baseUrl: "https://api.fish.audio",
        modelId: "s2-pro",
        apiKey: "test-key",
        voiceId: "voice-1",
      },
      "First sentence. Second sentence.",
      {
        onAudio: (chunk) => audio.push(chunk),
        socketFactory: () => socket,
        stopGraceMs: 0,
      },
    );

    const frames = socket.sent.map((bytes) => decodeMsgpack(bytes));
    expect(frames[0]).toMatchObject({
      event: "start",
      request: { format: "pcm", sample_rate: 24000, reference_id: "voice-1" },
    });
    expect(frames.filter((frame) => frame?.event === "text")).toHaveLength(2);
    expect(frames.filter((frame) => frame?.event === "flush")).toHaveLength(2);
    expect(frames.at(-1)?.event).toBe("stop");
    expect(audio).toEqual([new Uint8Array([1, 2, 3])]);
  });

  /**
   * Fish discards the rest of the turn when `stop` arrives in the same tick as
   * the text frames: the socket never emits `finish` and the greeting stops
   * mid-sentence (measured 378 KB truncated vs 470 KB complete).
   */
  it("defers the stop frame so the provider keeps the whole turn", async () => {
    const socket = new FakeSocket();
    const pending = streamFishTts(
      {
        providerName: "fish-audio",
        providerType: "preset",
        baseUrl: "https://api.fish.audio",
        modelId: "s2-pro",
        apiKey: "test-key",
        voiceId: "voice-1",
      },
      "First sentence. Second sentence.",
      { onAudio: () => undefined, socketFactory: () => socket, stopGraceMs: 30 },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    const beforeStop = socket.sent.map((bytes) => decodeMsgpack(bytes));
    expect(beforeStop.filter((frame) => frame?.event === "text")).toHaveLength(2);
    expect(beforeStop.some((frame) => frame?.event === "stop")).toBe(false);

    await pending;
    const frames = socket.sent.map((bytes) => decodeMsgpack(bytes));
    expect(frames.at(-1)?.event).toBe("stop");
  });
});
