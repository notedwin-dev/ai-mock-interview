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

/**
 * Emits three audio frames shortly after the flush and then stays quiet, the
 * way Fish behaves while it is still synthesizing the tail of a reply.
 */
class QuietAfterAudioSocket implements FishTtsSocket {
  readyState = 1;
  sent: Uint8Array[] = [];
  stopSentAfterAudio = false;
  private audioSent = 0;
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
    if (frame?.event === "flush") {
      for (const index of [1, 2, 3]) {
        setTimeout(() => {
          this.audioSent += 1;
          this.handlers.get("message")?.(
            encodeMsgpack({ event: "audio", audio: new Uint8Array([index, index, index]) }),
          );
        }, index * 20);
      }
      return;
    }
    if (frame?.event === "stop") {
      if (this.audioSent === 3) this.stopSentAfterAudio = true;
      queueMicrotask(() => {
        this.handlers.get("message")?.(encodeMsgpack({ event: "finish", reason: "stop" }));
      });
    }
  }

  close(): void {}
  terminate(): void {}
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

  it("opens a start frame, streams the text then one flush and forwards audio", async () => {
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
    // One flush for the whole reply; a flush per sentence made Fish synthesize
    // each sentence separately and stalled the greeting mid-answer.
    expect(frames.filter((frame) => frame?.event === "flush")).toHaveLength(1);
    expect(frames.findIndex((frame) => frame?.event === "flush")).toBeGreaterThan(
      frames.map((frame) => frame?.event).lastIndexOf("text"),
    );
    expect(frames.at(-1)?.event).toBe("stop");
    expect(audio).toEqual([new Uint8Array([1, 2, 3])]);
  });

  /**
   * Fish joins consecutive text events without inserting whitespace itself, and
   * `splitSpeechChunks` trims each chunk, so the separator at a split point has
   * to be sent explicitly or `alpha alpha` arrives as `alphaalpha`.
   */
  it("re-adds the separator between text frames", async () => {
    const socket = new FakeSocket();
    const answer = Array.from({ length: 40 }, (_, index) => `token${index}`).join(" ");
    expect(answer.length).toBeGreaterThan(180);
    await streamFishTts(
      { ...route, modelId: "s1" },
      answer,
      { onAudio: () => undefined, socketFactory: () => socket, stopGraceMs: 0 },
    );

    const texts = socket.sent
      .map((bytes) => decodeMsgpack(bytes))
      .filter((frame) => frame?.event === "text")
      .map((frame) => String(frame?.text));
    // A split mid-sentence keeps the space, so the frames reconstruct the
    // spoken text exactly instead of merging two words.
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join("")).toBe(answer);
    expect(texts.slice(0, -1).every((text) => text.endsWith(" "))).toBe(true);
    expect(texts.at(-1)?.endsWith(" ")).toBe(false);
  });

  /**
   * A token longer than the window has no whitespace to cut at, so the splitter
   * forces a cut inside it. No separator was removed there, so the frames must
   * rejoin exactly; adding a space would hand Fish a corrupted URL.
   */
  it("does not add a space at a forced cut inside a long token", async () => {
    const socket = new FakeSocket();
    const url = `https://example.com/${"a".repeat(170)}`;
    expect(url.length).toBeGreaterThan(180);
    await streamFishTts(
      { ...route, modelId: "s1" },
      url,
      { onAudio: () => undefined, socketFactory: () => socket, stopGraceMs: 0 },
    );

    const texts = socket.sent
      .map((bytes) => decodeMsgpack(bytes))
      .filter((frame) => frame?.event === "text")
      .map((frame) => String(frame?.text));
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.join("")).toBe(url);
  });

  /**
   * A forced cut can land next to whitespace that is not an ASCII space, such
   * as the tab before `b`. That whitespace separates words, so it has to be
   * restored even though the cut was forced rather than taken at a word
   * boundary.
   */
  it("keeps whitespace removed at a forced cut", async () => {
    for (const whitespace of ["\t", "\n"]) {
      const socket = new FakeSocket();
      const input = `${"a".repeat(179)}${whitespace}b`;
      expect(input.length).toBeGreaterThan(180);
      await streamFishTts(
        { ...route, modelId: "s1" },
        input,
        { onAudio: () => undefined, socketFactory: () => socket, stopGraceMs: 0 },
      );

      const texts = socket.sent
        .map((bytes) => decodeMsgpack(bytes))
        .filter((frame) => frame?.event === "text")
        .map((frame) => String(frame?.text));
      expect(texts.length).toBeGreaterThan(1);
      expect(texts.join("").replace(/\s+/g, " ")).toBe(`${"a".repeat(179)} b`);
    }
  });

  /**
   * The greeting stalled between sentences because each flush started its own
   * synthesis job. The reply is buffered and flushed once, and `stop` now waits
   * for the audio to go quiet so the tail is never cut.
   */
  it("waits for the audio to go quiet before sending stop", async () => {
    const socket = new QuietAfterAudioSocket();
    const audio: Uint8Array[] = [];
    const started = Date.now();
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
        stopGraceMs: 5_000,
        stopIdleMs: 80,
      },
    );

    // All three provider frames were forwarded before stop was requested.
    expect(audio).toHaveLength(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
    const frames = socket.sent.map((bytes) => decodeMsgpack(bytes));
    expect(frames.at(-1)?.event).toBe("stop");
    expect(socket.stopSentAfterAudio).toBe(true);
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
