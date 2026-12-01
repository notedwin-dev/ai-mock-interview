import { describe, expect, it } from "vitest";
import { encodeMsgpack, decodeMsgpack } from "@/lib/providers/msgpack";
import { streamFishTts, splitSpeechChunks, type FishTtsSocket } from "./fish-tts-stream";
import { withFishStyle } from "./tts";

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

describe("Fish live TTS", () => {
  it("adds a warm delivery cue only on S2-family models", () => {
    expect(withFishStyle("Hello.", "s2.1-pro-free")).toBe(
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
});
