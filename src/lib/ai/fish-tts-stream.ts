import WebSocket from "ws";
import { decodeMsgpack, encodeMsgpack } from "@/lib/providers/msgpack";
import { assertTtsWireSupported, TtsError, withFishStyle, type TtsRoute } from "./tts";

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
/**
 * Fish keeps generating audio long after the last text frame, so the deadline
 * has to cover a throttled free-tier synthesis (measured: ~58 s for a ten
 * second greeting) instead of the old 30 s, which cut every long reply.
 */
const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * Fish drops the rest of the turn if `stop` arrives in the same tick as the
 * text frames: the socket then never emits `finish` and the audio stops
 * mid-sentence. Deferring `stop` until the provider has consumed the text
 * restores the complete reply (measured 378 KB truncated vs 470 KB complete).
 */
const STOP_GRACE_MS = 8_000;
/**
 * Send one `flush` for the whole reply, not one per sentence. Flushing each
 * sentence made Fish synthesize them as separate jobs: the greeting stalled
 * 6.7 s between sentences and took 24.9 s end to end, against a 1.2 s worst
 * gap and 7.6 s with a single flush (measured 6 Dec 2026 on `s3-pro-free`).
 * After the flush, `stop` waits for the audio to go quiet so a tail phrase is
 * never cut, and the grace window above stays as the backstop.
 */
const STOP_IDLE_MS = 1_600;
const STOP_IDLE_MS_CAP = 24_000;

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
  /** Delay between the last text frame and `stop`; 0 restores the immediate send. */
  stopGraceMs?: number;
  /** Wait for the audio to go quiet before sending `stop`; 0 disables it. */
  stopIdleMs?: number;
  socketFactory?: (url: string, headers: Record<string, string>) => FishTtsSocket;
}

/**
 * Splits a reply into speech-sized chunks without cutting mid-word. A 180-char
 * cap keeps the first TextEvent small enough for low time-to-first-audio while
 * preserving sentence punctuation for prosody.
 */
const SENTENCE_TERMINATORS = new Set([".", "!", "?", "。", "！", "？"]);

/**
 * A speech chunk plus the boundary that follows it. `separator` is true only
 * when the splitter removed whitespace at that boundary; a forced cut inside a
 * token (no whitespace to remove) must not gain a space.
 */
interface SpeechChunk {
  text: string;
  separator: boolean;
}

/**
 * A run of terminators belongs to the sentence (`Wait...`, `Really?!`). An
 * ASCII terminator only ends the sentence when whitespace or the end of the
 * text follows, so operator-heavy or dotted tokens (`!!value`, `foo.bar`,
 * `3.14`) are never cut in half. CJK terminators do not need whitespace.
 */
function splitSentences(text: string): SpeechChunk[] {
  const parts: SpeechChunk[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (!SENTENCE_TERMINATORS.has(text[index]!)) continue;
    let end = index + 1;
    while (end < text.length && SENTENCE_TERMINATORS.has(text[end]!)) end += 1;
    const next = text[end];
    const cjk = /[。！？]/.test(text.slice(index, end));
    if (cjk || next === undefined || /\s/.test(next)) {
      const piece = text.slice(start, end).trim();
      // ASCII sentences are separated by whitespace, which the trim above
      // removes; CJK sentences run together and must not gain a space.
      if (piece) parts.push({ text: piece, separator: /\s/.test(next ?? "") });
      start = end;
    }
    index = end - 1;
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push({ text: tail, separator: false });
  return parts;
}

/**
 * Boundary-aware splitter shared by the public helper and the live wire.
 * `separator` records whether the cut dropped whitespace, so the emit loop can
 * restore one space at word boundaries without corrupting a forced cut.
 */
function splitSpeechChunkParts(text: string, maxChars = 180): SpeechChunk[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const sentences = splitSentences(trimmed);
  const chunks: SpeechChunk[] = [];
  for (const sentence of sentences) {
    let remaining = sentence.text.trim();
    while (remaining.length > maxChars) {
      const wordCut = remaining.lastIndexOf(" ", maxChars);
      const forced = wordCut < Math.floor(maxChars / 2);
      const cut = forced ? maxChars : wordCut;
      const left = remaining.slice(0, cut);
      const right = remaining.slice(cut);
      // Both `trim()` calls below can drop whitespace at this cut, and it is
      // not always the ASCII space the word branch cuts at: a forced cut can
      // land next to a tab, newline or other whitespace, which still separates
      // words and must be restored. Only a cut inside an unbroken token (no
      // whitespace either side) stays separator-free.
      const removedWhitespace = /\s$/.test(left) || /^\s/.test(right);
      chunks.push({ text: left.trim(), separator: removedWhitespace });
      remaining = right.trim();
    }
    if (remaining) chunks.push({ text: remaining, separator: sentence.separator });
  }
  return chunks;
}

export function splitSpeechChunks(text: string, maxChars = 180): string[] {
  return splitSpeechChunkParts(text, maxChars).map((chunk) => chunk.text);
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
  // The streamed wire must enforce the same catalogue gate as unary synthesis:
  // an unrecognised Fish model would otherwise open a live paid session and
  // could be silently served by a different model than the configured one.
  assertTtsWireSupported(route);
  const chunks = splitSpeechChunkParts(withFishStyle(text, route.modelId));
  if (chunks.length === 0) {
    throw new TtsError("invalid_audio", "There is no text to synthesize.");
  }
  // Abort events are not replayed to listeners registered later, so a request
  // that was cancelled while the route resolved its provider must never open a
  // socket at all.
  if (options.signal?.aborted) {
    throw new TtsError("generation_failed", "The voice stream was cancelled.");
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
  const stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  const stopIdleMs = options.stopIdleMs ?? STOP_IDLE_MS;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let stopSent = false;
  let abortListener: (() => void) | null = null;

  return await new Promise<void>((resolve, reject) => {
    /** Clear the deadline and abort hook; socket listeners are handled below. */
    const clearPending = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = null;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      if (abortListener && options.signal) {
        options.signal.removeEventListener("abort", abortListener);
      }
      abortListener = null;
    };
    /**
     * Drop the stream handlers but keep a terminal `error` listener until the
     * socket reports `close`: `ws` schedules an asynchronous `error` when a
     * CONNECTING socket is closed (and a reset can error after `finish`), and
     * an unhandled `error` event would terminate the server worker.
     */
    const detachUntilClose = () => {
      socket.removeAllListeners?.();
      socket.on("error", () => undefined);
      socket.on("close", () => socket.removeAllListeners?.());
    };
    const closeSocket = () => {
      detachUntilClose();
      try {
        socket.close();
      } catch {
        // Already closed.
        socket.removeAllListeners?.();
      }
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearPending();
      closeSocket();
      reject(new TtsError("generation_failed", message));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      clearPending();
      detachUntilClose();
      resolve();
    };

    timer = setTimeout(
      () => fail("The configured voice provider did not finish streaming this turn."),
      timeoutMs,
    );
    /** Ask Fish to finish; only valid once the text frames have been accepted. */
    const sendStop = () => {
      stopTimer = null;
      if (settled || stopSent) return;
      stopSent = true;
      try {
        socket.send(encodeMsgpack({ event: "stop" }));
      } catch {
        fail("The configured voice provider could not start the voice stream.");
      }
    };
    /**
     * Each audio frame pushes the quiet window out, so `stop` lands after the
     * last phrase instead of cutting it. The grace timer above still caps the
     * wait if the provider never goes quiet.
     */
    const noteAudio = () => {
      if (settled || stopSent || stopIdleMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(sendStop, Math.min(stopIdleMs, STOP_IDLE_MS_CAP));
    };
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
        // Text events have no whitespace contract of their own: Fish expects the
        // client to send the spaces between words, and the splitter trims each
        // chunk. Put a separator back only where the split actually removed
        // whitespace, so `alpha alpha` stays `alphaalpha`-free and `there. How`
        // does not become `there.How`, while a forced cut inside an unbroken
        // token (a URL, say) is rejoined with nothing. The final frame carries
        // no trailing space, so the reply never ends in one that the provider
        // could read as a pause.
        for (const [index, chunk] of chunks.entries()) {
          const text = index < chunks.length - 1 && chunk.separator ? `${chunk.text} ` : chunk.text;
          socket.send(encodeMsgpack({ event: "text", text }));
        }
        // One flush for the whole reply: Fish starts a separate synthesis job
        // per flush, and a per-sentence flush stalled the greeting mid-answer.
        socket.send(encodeMsgpack({ event: "flush" }));
        if (stopGraceMs <= 0) {
          sendStop();
        } else {
          stopTimer = setTimeout(sendStop, stopGraceMs);
        }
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
        if (audio && audio.byteLength > 0) {
          noteAudio();
          options.onAudio(audio);
        }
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
