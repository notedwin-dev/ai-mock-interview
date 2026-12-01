import WebSocket from "ws";
import { decodeMsgpack, encodeMsgpack } from "@/lib/providers/msgpack";
import { TtsError, withFishStyle, type TtsRoute } from "./tts";

/**
 * Fish Audio live TTS (`wss://api.fish.audio/v1/tts/live`).
 *
 * The unary `/v1/tts` endpoint waits for the whole reply before returning any
 * audio. Fish documents a bidirectional MessagePack session instead: send a
 * `start` frame, stream `text` frames, flush each sentence, and receive `audio`
 * chunks as they are generated. The runtime previously only used the unary
 * wire; the capability probe already used the WebSocket wire, so this module
 * reuses the same codec and exact model header.
 *
 * The provider key is used only for this socket and never leaves the server.
 */

const FISH_TTS_LIVE_PATH = "/v1/tts/live";
const SAMPLE_RATE = 24_000;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Minimal socket surface needed here; the `ws` client satisfies it. */
export interface FishTtsSocket {
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "open" | "message" | "error" | "close", listener: (payload?: unknown) => void): void;
  removeAllListeners?(): void;
}

export interface FishTtsStreamOptions {
  onAudio: (chunk: Uint8Array) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  socketFactory?: (url: string, headers: Record<string, string>) => FishTtsSocket;
}

/**
 * Splits a reply into speech-sized chunks without cutting mid-word. A 180-char
 * cap keeps the first TextEvent small enough for low time-to-first-audio while
 * preserving sentence punctuation for prosody.
 */
export function splitSpeechChunks(text: string, maxChars = 180): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const sentences = trimmed.match(/[^.!?。！？]+[.!?。！？]?/g) ?? [trimmed];
  const chunks: string[] = [];
  for (const sentence of sentences) {
    let remaining = sentence.trim();
    while (remaining.length > maxChars) {
      let cut = remaining.lastIndexOf(" ", maxChars);
      if (cut < Math.floor(maxChars / 2)) cut = maxChars;
      chunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
  }
  return chunks;
}

function fishTtsUrl(route: TtsRoute): string {
  const base = new URL(route.baseUrl);
  const protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${base.host}${FISH_TTS_LIVE_PATH}`;
}

function asAudioBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return null;
}

export async function streamFishTts(
  route: TtsRoute,
  text: string,
  options: FishTtsStreamOptions,
): Promise<void> {
  const chunks = splitSpeechChunks(withFishStyle(text, route.modelId));
  if (chunks.length === 0) {
    throw new TtsError("invalid_audio", "There is no text to synthesize.");
  }

  const url = fishTtsUrl(route);
  const headers = {
    authorization: `Bearer ${route.apiKey}`,
    model: route.modelId,
  };
  const socket = options.socketFactory
    ? options.socketFactory(url, headers)
    : (new WebSocket(url, { headers }) as unknown as FishTtsSocket);

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let abortListener: (() => void) | null = null;

  return await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (abortListener && options.signal) {
        options.signal.removeEventListener("abort", abortListener);
      }
      abortListener = null;
      socket.removeAllListeners?.();
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      reject(new TtsError("generation_failed", message));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    timer = setTimeout(
      () => fail("The configured voice provider did not finish streaming this turn."),
      timeoutMs,
    );
    abortListener = () => {
      fail("The voice stream was cancelled.");
      try {
        socket.terminate();
      } catch {
        // Already closed.
      }
    };
    options.signal?.addEventListener("abort", abortListener, { once: true });

    socket.on("open", () => {
      try {
        socket.send(
          encodeMsgpack({
            event: "start",
            request: {
              // Fish requires `text`, but the live session sends the actual
              // content through TextEvents.
              text: "",
              format: "pcm",
              sample_rate: SAMPLE_RATE,
              chunk_length: 100,
              latency: "low",
              ...(route.voiceId ? { reference_id: route.voiceId } : {}),
            },
          }),
        );
        for (const chunk of chunks) {
          socket.send(encodeMsgpack({ event: "text", text: chunk }));
          // Flush each sentence so the first audio arrives before the whole
          // reply has been generated; without it the server buffers by
          // chunk_length and the candidate hears silence.
          socket.send(encodeMsgpack({ event: "flush" }));
        }
        socket.send(encodeMsgpack({ event: "stop" }));
      } catch {
        fail("The configured voice provider could not start the voice stream.");
      }
    });

    socket.on("message", (payload) => {
      const bytes = asAudioBytes(payload);
      if (!bytes) return;
      let frame: Record<string, unknown> | null;
      try {
        frame = decodeMsgpack(bytes);
      } catch {
        return; // Ignore malformed provider frames; the timeout still bounds us.
      }
      if (!frame) return;
      const event = typeof frame.event === "string" ? frame.event.toLowerCase() : "";
      if (event === "audio") {
        const audio = asAudioBytes(frame.audio);
        if (audio && audio.byteLength > 0) options.onAudio(audio);
        return;
      }
      if (event === "finish") {
        const reason = typeof frame.reason === "string" ? frame.reason.toLowerCase() : "";
        if (reason === "stop") finish();
        else fail("The configured voice provider could not synthesize this turn.");
        return;
      }
      if (event === "error") {
        fail("The configured voice provider could not synthesize this turn.");
      }
    });

    socket.on("error", () => {
      fail("The configured voice provider could not be reached.");
    });
    socket.on("close", () => {
      // A provider may close immediately after `finish`; that path already
      // resolved. An unexpected close is a failure.
      if (!settled) fail("The configured voice provider closed the voice stream.");
    });
  });
}
