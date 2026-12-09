/**
 * Planner transport for the composed conversation port.
 *
 * This module is the only place that knows the planner's generation routes:
 * the JSON turn route, the streamed/unary speech routes and the SSE PCM relay.
 * The adapter above it owns the conversation behaviour; the port branch on the
 * stream being refused is the existing planner rule, not a provider branch.
 *
 * Wraps:
 * - `planner/composed-turn.ts` (turn body/result shape; the request is issued
 *   here so the adapter's abort signal and idempotency key reach the wire)
 * - `planner/composed-speech.ts` (stream-first request and unary playback)
 * - `planner/audio-capture.ts` / `interview-room/pcm-upload.ts` (PCM relay)
 * - `interview-room/live-bridge.ts` (SSE event parsing and reconnect ids)
 *
 * `GET /asr/config` decides the recognition path, exactly as the interviewer
 * room does: "stream" keeps the SSE + PCM relay, "batch" records one
 * MediaRecorder utterance window and uploads it to `/asr/batch` on finalize.
 * The mode is server-owned; this transport never switches between them.
 */

import type { AgentResult, ChatMessage } from "@/lib/interview/planner/composed-turn";
import {
  playComposedStream,
  releaseUnaryPlayback,
  requestComposedSpeech,
} from "@/lib/interview/planner/composed-speech";
import {
  recorderWindowMime,
  startPcmRelay,
  toBase64,
} from "@/lib/interview/planner/audio-capture";
import { nextDraftText } from "@/lib/interview/planner/quiet-committer";
import {
  assertPcmUploadOk,
  createBoundedPcmUploader,
  mergePcmBase64,
  type BoundedPcmUploader,
  type PcmUploadFailure,
} from "@/lib/interview/interview-room/pcm-upload";
import {
  LIVE_BRIDGE_CONNECT_FAILED_MESSAGE,
  LIVE_BRIDGE_FAILED_MESSAGE,
  LIVE_BRIDGE_TIMEOUT_MESSAGE,
  liveBridgeStreamToRelease,
  nextLiveBridgeStream,
  parseLiveBridgeEvent,
} from "@/lib/interview/interview-room/live-bridge";
import {
  COMPOSED_ERROR_FALLBACKS,
  ComposedTransportError,
  type ComposedCaptureHandlers,
  type ComposedCaptureSession,
  type ComposedOpenInput,
  type ComposedOpening,
  type ComposedReply,
  type ComposedTransport,
  type ComposedTurnInput,
  type ComposedUtterance,
} from "../adapters/composed";

const READY_TIMEOUT_MS = 12_000;
/** The ASR route gives the provider 2 s to finalize before it closes. */
const FINALIZE_TAIL_TIMEOUT_MS = 2_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_MESSAGE_LENGTH = 300;
/**
 * How often the recorder hands over a chunk the relay gate may keep.
 *
 * The window boundary is the eligibility decision, so this interval is also
 * the largest span of audio that one contaminated window can take with it.
 * At 1 s a window that began during interviewer playback but held the
 * candidate's whole answer after playback ended was dropped outright. A short
 * interval keeps the playback-contaminated slice to the first 100 ms and lets
 * the answer that follows land in its own eligible windows.
 */
const BATCH_CHUNK_TIMESLICE_MS = 100;
/**
 * How often the batch relay gate is sampled between chunks. Two active samples
 * at the ends of a window do not prove the whole window was eligible, so a
 * playback span inside one window needs an interior observation. Sampling
 * inside one timeslice also lets a recorder roll as soon as playback ends, so
 * a short answer muted before the first chunk boundary is still recorded from
 * a clean generation.
 */
const BATCH_ELIGIBILITY_SAMPLE_MS = 50;
/** How long finalize waits for the recorder's last chunk before releasing. */
const BATCH_STOP_TIMEOUT_MS = 2_500;
const BATCH_UPLOAD_FAILED_MESSAGE = "Voice input could not be transcribed. Try again.";
/**
 * A recorder generation that could not be replaced leaves a hole in the take.
 * The retained bytes stop at that hole, so uploading them would present a
 * truncated answer as a complete one.
 */
const BATCH_CAPTURE_LOST_MESSAGE =
  "Recording stopped before your answer finished. Turn the microphone back on and answer again.";

const SAFE_CODE = /^[a-z0-9_]{1,64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const URL_PATTERN = /\b(?:https?|wss?|blob):\/\/[^\s"'<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_PATTERN =
  /\b([a-z0-9_.-]*(?:token|secret|key|signature|sig|password)[a-z0-9_.-]*)\s*[:=]\s*[^\s,;]+/gi;

/**
 * Make a provider/server message safe to show and log: no URLs (they carry
 * signed query strings), no credentials, no control characters, ASCII only.
 */
export function sanitizeTransportMessage(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const clean = value
    .replace(URL_PATTERN, "[url]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(SECRET_PATTERN, "$1=[redacted]")
    .replace(CONTROL_CHARS, " ")
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_MESSAGE_LENGTH);
  return clean || fallback;
}

function disposedError(): ComposedTransportError {
  const fallback = COMPOSED_ERROR_FALLBACKS.disposed;
  return new ComposedTransportError(fallback.code, fallback.message, fallback.retryable);
}

function abortedError(): ComposedTransportError {
  return new ComposedTransportError("aborted", "The request was cancelled.", false);
}

function speechError(): ComposedTransportError {
  const fallback = COMPOSED_ERROR_FALLBACKS.speech;
  return new ComposedTransportError(fallback.code, fallback.message, fallback.retryable);
}

function audioUnavailableError(): ComposedTransportError {
  return new ComposedTransportError(
    "audio_unavailable",
    "Audio playback is not available in this browser.",
    false,
  );
}

function invalidResultError(): ComposedTransportError {
  return new ComposedTransportError(
    "provider_invalid_output",
    "The interviewer did not return a reply.",
    true,
  );
}

function batchUploadError(): ComposedTransportError {
  return new ComposedTransportError("mic_failed", BATCH_UPLOAD_FAILED_MESSAGE, true);
}

/**
 * The take itself is gone, not merely untranscribed: a recorder generation was
 * lost and the audio spoken while none ran cannot be uploaded or retried.
 * `capture_failed` is the adapter's death code, so it drops this handle and
 * offers a fresh microphone instead of showing a partial answer as complete.
 */
function batchCaptureLostError(): ComposedTransportError {
  return new ComposedTransportError("capture_failed", BATCH_CAPTURE_LOST_MESSAGE, true);
}

function batchUnavailableError(): ComposedTransportError {
  return new ComposedTransportError(
    "mic_failed",
    "Voice recording is not available in this browser.",
    false,
  );
}

interface ErrorEnvelope {
  code?: string;
  message?: string;
}

function readErrorEnvelope(body: unknown): ErrorEnvelope {
  if (!body || typeof body !== "object") return {};
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object") return {};
  const record = error as { code?: unknown; message?: unknown };
  return {
    code: typeof record.code === "string" ? record.code : undefined,
    message: typeof record.message === "string" ? record.message : undefined,
  };
}

function errorFromResponse(status: number, body: unknown): ComposedTransportError {
  const envelope = readErrorEnvelope(body);
  const code =
    envelope.code && SAFE_CODE.test(envelope.code)
      ? envelope.code
      : status >= 500
        ? "provider_failed"
        : "request_rejected";
  const fallback =
    status >= 500
      ? "The service is temporarily unavailable. Try again."
      : "The request was rejected.";
  const message = sanitizeTransportMessage(envelope.message, fallback);
  const retryable = status >= 500 || status === 408 || status === 425 || status === 429;
  return new ComposedTransportError(code, message, retryable);
}

function readAgentResult(body: unknown): AgentResult {
  const result =
    body && typeof body === "object"
      ? (body as { result?: unknown }).result
      : undefined;
  if (!result || typeof result !== "object") throw invalidResultError();
  const record = result as Record<string, unknown>;
  const reply = typeof record.reply === "string" ? record.reply.trim() : "";
  if (!reply) throw invalidResultError();
  return {
    reply,
    missingFields: Array.isArray(record.missingFields)
      ? record.missingFields.filter((field): field is string => typeof field === "string")
      : [],
    config: (record.config as AgentResult["config"] | undefined) ?? null,
    ready: record.ready === true,
  };
}

interface LinkedSignal {
  signal: AbortSignal;
  release: () => void;
}

/** Abort when either the caller's signal or the transport lifecycle aborts. */
function linkSignals(first: AbortSignal, second: AbortSignal): LinkedSignal {
  if (first.aborted) return { signal: first, release: () => {} };
  if (second.aborted) return { signal: second, release: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  first.addEventListener("abort", abort, { once: true });
  second.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    release: () => {
      first.removeEventListener("abort", abort);
      second.removeEventListener("abort", abort);
    },
  };
}

/**
 * Race a promise that has no signal support (the speech helper) against the
 * transport's abort signal. The helper still stops on its `isCurrent` check.
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortedError());
      return;
    }
    const onAbort = () => reject(abortedError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

function safeIdempotencyKey(value: string): string {
  return value.replace(/[^\x21-\x7e]/g, "").slice(0, 200);
}

function newCaptureId(): string {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === "function") return source.randomUUID();
  return `capture-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function revokeObjectUrl(url: string): void {
  if (typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // A revoked or unsupported object URL is already harmless.
    }
  }
}

interface CaptureRuntime {
  handlers: ComposedCaptureHandlers;
  stream: MediaStream;
  source: EventSource;
  uploader: BoundedPcmUploader | null;
  stopRelay: (() => void) | null;
  streamId: string | null;
  ready: boolean;
  stopped: boolean;
  relayStopped: boolean;
  finalizing: boolean;
  draft: string;
  boundary: string | null;
  commitSnapshot: string | null;
  itemId: string;
  baseId: string;
  answerSeq: number;
  pushedAny: boolean;
  failed: boolean;
  readyTimer: ReturnType<typeof setTimeout> | null;
  settleReady: ((ready: boolean) => void) | null;
  handshakeFailure: string;
  tailSeen: boolean;
  tailWaiter: (() => void) | null;
  finalizeConsumed: boolean;
  finalizePromise: Promise<{ text: string; itemId?: string } | null> | null;
  /** The finalized transcript was already handed to one finalize caller. */
  tailDelivered: boolean;
}

interface CaptureTail {
  text: string;
  itemId?: string;
}

/** A capture runtime that may hand its finalized transcript to one caller. */
interface TailClaim {
  tailDelivered: boolean;
}

/**
 * Hand a finalized recording's transcript to exactly one caller. The hook can
 * flush the buffered voice and then mute while that flush is still waiting on
 * the provider; both calls join the same finalize work, but the words may be
 * posted only once.
 */
async function claimTail(
  runtime: TailClaim,
  work: Promise<CaptureTail | null>,
): Promise<CaptureTail | null> {
  const tail = await work;
  if (runtime.tailDelivered) return null;
  runtime.tailDelivered = true;
  return tail;
}

type AsrMode = "stream" | "batch";

/**
 * One `MediaRecorder` generation. The browser writes the WebM container
 * initialisation data into a recorder's first chunk, so a generation can only
 * be appended to from that chunk onward: dropping the first one leaves a
 * headerless stream, and dropping one in the middle leaves a hole. A window
 * that must not be uploaded therefore closes the generation instead of being
 * skipped inside it.
 */
interface BatchRun {
  recorder: MediaRecorder;
  /** The run's first chunk was retained, so the header is in the upload. */
  headerKept: boolean;
  /** The run was rolled; chunks after this point are ignored. */
  closed: boolean;
  /** Chunks this recorder delivered, retained or not. */
  chunkCount: number;
  /**
   * Retained chunks of this generation only. A recorder's first chunk carries
   * the container initialisation data, so chunks of two generations must never
   * be concatenated into one upload; each generation becomes its own upload.
   */
  chunks: Blob[];
  /**
   * The relay gate at the start of the window the next chunk belongs to, or
   * null while this capture generation is still being activated. A chunk that
   * arrives after interviewer playback cleared must still be judged by the
   * gate at recording time, not only by the gate now.
   */
  activeAtWindowStart: boolean | null;
  /**
   * True when any interior sample of the window in progress saw the gate
   * closed. Playback can start and end between two chunk boundaries, so the
   * state at both ends alone is not proof the window was fully eligible.
   */
  windowSawInactive: boolean;
  done: Promise<void>;
  settle: (() => void) | null;
}

interface BatchRuntime {
  handlers: ComposedCaptureHandlers;
  stream: MediaStream;
  recorderCtor: typeof MediaRecorder;
  /** The generation currently recording, or null between generations. */
  run: BatchRun | null;
  /**
   * Generations that retained at least one chunk, in capture order. Each is
   * uploaded separately: a take may span an interviewer playback gap, and one
   * Blob must never hold two recorder container streams.
   */
  runs: BatchRun[];
  /**
   * True once a recorder generation was lost without its replacement starting.
   * Whatever is retained after that point is not one continuous answer, so
   * finalize refuses to upload it even when a later retry did recover the
   * recorder: the missing audio would be presented as complete.
   */
  recorderLost: boolean;
  mimeType: string;
  sawActiveAudio: boolean;
  stopped: boolean;
  finalizing: boolean;
  /** Samples the gate between chunk boundaries. */
  sampleTimer: ReturnType<typeof setTimeout> | null;
  finalizeConsumed: boolean;
  finalizePromise: Promise<CaptureTail | null> | null;
  /** The finalized transcript was already handed to one finalize caller. */
  tailDelivered: boolean;
  itemId: string;
}

const UPLOAD_FAILURE_MESSAGES: Record<PcmUploadFailure, string> = {
  overflow: "Live transcription could not keep up. Try again.",
  timeout: "Live transcription timed out. Try again.",
  delivery: "Live transcription stopped. Check your connection and try again.",
};

export interface PlannerComposedTransportOptions {
  /**
   * The generation this transport talks to. The page mints it on the first
   * `open`, so it may hand over the resolver instead of waiting for the id.
   */
  generationId: string | (() => Promise<string>);
  /**
   * Observe the validated result of every server turn. The confirmation step
   * needs the structured config, which the composed reply shape deliberately
   * drops. Observers are page-side notifications, never part of the turn.
   */
  onResult?: (result: AgentResult) => void;
  /**
   * How long finalize waits for the recorder's last chunk. A recorder that
   * never reports it must not hold the microphone or the caller forever.
   */
  batchStopTimeoutMs?: number;
  /**
   * Microphone chosen in the waiting room. Applied to capture so the room does
   * not silently switch to the browser default; an unknown id makes the
   * browser reject the request, which surfaces as a normal microphone error.
   */
  micDeviceId?: string | null;
}

/**
 * Create the planner-surface transport. One instance owns one generation's
 * conversation, speech playback and (at most one) capture session.
 */
export function createPlannerComposedTransport({
  generationId,
  onResult,
  batchStopTimeoutMs = BATCH_STOP_TIMEOUT_MS,
  micDeviceId,
}: PlannerComposedTransportOptions): ComposedTransport {
  let boundGenerationId: string | null =
    typeof generationId === "string" ? generationId : null;
  let binding: Promise<string> | null = null;
  let baseUrl = boundGenerationId
    ? `/api/v1/interviews/composed-generation/${encodeURIComponent(boundGenerationId)}`
    : "";
  const lifecycle = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let capture: CaptureRuntime | null = null;
  let batch: BatchRuntime | null = null;
  let history: ChatMessage[] = [];
  let lastTurn: { key: string; reply: ComposedReply } | null = null;
  // The opening posts the greeting turn; a submit that starts while it is in
  // flight must wait for it, or `history = [greeting]` would wipe the answer
  // that was already appended and the next model request would omit it.
  let opening: Promise<void> | null = null;
  let openingError: unknown = null;

  let playbackContext: AudioContext | null = null;
  let playbackSources: AudioBufferSourceNode[] = [];
  let unaryAudio: HTMLAudioElement | null = null;
  let unaryUrl: string | null = null;
  let playbackToken = 0;

  function ensureUsable(): void {
    if (disposed) throw disposedError();
  }

  /**
   * Resolve the generation exactly once. A rejected resolver is cleared so the
   * page's retry can mint a fresh generation, matching its retry contract.
   */
  function bindGeneration(): Promise<string> {
    if (boundGenerationId) return Promise.resolve(boundGenerationId);
    if (typeof generationId === "string") {
      boundGenerationId = generationId;
      baseUrl = `/api/v1/interviews/composed-generation/${encodeURIComponent(generationId)}`;
      return Promise.resolve(generationId);
    }
    if (!binding) {
      binding = generationId().then(
        (id) => {
          boundGenerationId = id;
          baseUrl = `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}`;
          return id;
        },
        (cause: unknown) => {
          binding = null;
          throw cause;
        },
      );
    }
    return binding;
  }

  function trackTimer(timer: ReturnType<typeof setTimeout>): void {
    timers.add(timer);
  }

  function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer === null) return;
    clearTimeout(timer);
    timers.delete(timer);
  }

  function delay(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timers.add(timer);
      const onAbort = () => {
        clearTimeout(timer);
        timers.delete(timer);
        reject(abortedError());
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Fetch a route with the caller's abort signal, the transport lifecycle and
   * a deadline. `work` runs before the signal listeners are released so a
   * stalled body read is bounded too.
   */
  async function withFetch<T>(
    url: string,
    init: RequestInit,
    signal: AbortSignal,
    work: (response: Response) => Promise<T> | T,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const linked = linkSignals(signal, lifecycle.signal);
    const controller = new AbortController();
    let timedOut = false;
    const forward = () => controller.abort();
    if (linked.signal.aborted) controller.abort();
    else linked.signal.addEventListener("abort", forward, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    trackTimer(timer);
    try {
      let response: Response;
      try {
        response = await fetch(url, { ...init, signal: controller.signal });
      } catch {
        if (linked.signal.aborted) throw abortedError();
        if (timedOut) {
          throw new ComposedTransportError("timeout", "The request timed out.", true);
        }
        throw new ComposedTransportError(
          "network",
          "The request could not reach the server.",
          true,
        );
      }
      if (linked.signal.aborted) throw abortedError();
      return await work(response);
    } finally {
      clearTimer(timer);
      linked.signal.removeEventListener("abort", forward);
      linked.release();
    }
  }

  async function requestJson(url: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
    return withFetch(url, init, signal, async (response) => {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      if (!response.ok) throw errorFromResponse(response.status, body);
      if (body === null) {
        throw new ComposedTransportError(
          "invalid_response",
          "The server returned an unreadable response.",
          true,
        );
      }
      return body;
    });
  }

  function getPlaybackContext(): AudioContext {
    const Ctor = globalThis.AudioContext;
    if (!Ctor) throw audioUnavailableError();
    if (!playbackContext || playbackContext.state === "closed") {
      try {
        playbackContext = new Ctor({ sampleRate: 24_000 });
      } catch {
        throw audioUnavailableError();
      }
    }
    return playbackContext;
  }

  /** Stop every scheduled source and release the unary element/URL. */
  function stopPlayback(): void {
    playbackToken += 1;
    for (const source of playbackSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // A source that never started cannot be stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    playbackSources = [];
    releaseUnaryPlayback(unaryAudio, unaryUrl, revokeObjectUrl);
    unaryAudio = null;
    unaryUrl = null;
  }

  /** Play raw 24 kHz mono PCM16 until the last scheduled chunk is audible. */
  async function playPcm(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    onStart?: () => void,
  ): Promise<void> {
    const context = getPlaybackContext();
    if (context.state === "suspended") {
      try {
        await context.resume();
      } catch {
        // Fall through to the state check below.
      }
    }
    if (context.state !== "running") throw audioUnavailableError();

    const reader = body.getReader();
    const scheduled: AudioBufferSourceNode[] = [];
    let carry = new Uint8Array(0);
    let nextStart = 0;
    // The indicator belongs to audible audio, not to the request or the first
    // chunk arriving: report once, immediately after the first buffer is
    // scheduled to play.
    let reportedStart = false;
    const cancelReader = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancelReader, { once: true });

    try {
      while (true) {
        if (signal.aborted) throw abortedError();
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted) throw abortedError();

        const combined = new Uint8Array(carry.length + value.length);
        combined.set(carry, 0);
        combined.set(value, carry.length);
        const evenLength = combined.length - (combined.length % 2);
        if (evenLength === 0) {
          carry = combined;
          continue;
        }
        carry = combined.slice(evenLength);

        const samples = new Float32Array(evenLength / 2);
        const view = new DataView(combined.buffer, combined.byteOffset, evenLength);
        for (let index = 0; index < samples.length; index += 1) {
          samples[index] = view.getInt16(index * 2, true) / 32768;
        }

        const buffer = context.createBuffer(1, samples.length, 24_000);
        buffer.getChannelData(0).set(samples);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        const startAt = Math.max(context.currentTime + 0.03, nextStart);
        source.start(startAt);
        nextStart = startAt + buffer.duration;
        scheduled.push(source);
        playbackSources.push(source);
        if (!reportedStart) {
          reportedStart = true;
          onStart?.();
        }
      }

      if (signal.aborted) throw abortedError();
      const remainingMs = Math.max(0, (nextStart - context.currentTime) * 1000);
      if (remainingMs > 0) await delay(remainingMs, signal);
    } finally {
      signal.removeEventListener("abort", cancelReader);
      reader.releaseLock();
      if (signal.aborted) {
        for (const source of scheduled) {
          try {
            source.stop();
          } catch {
            // A source that never started cannot be stopped.
          }
        }
      }
      playbackSources = playbackSources.filter((source) => !scheduled.includes(source));
    }
  }

  /** Play a unary blob through an `<audio>` element. */
  async function playUnary(
    response: Response,
    signal: AbortSignal,
    onStart?: () => void,
  ): Promise<void> {
    let blob: Blob;
    try {
      blob = await response.blob();
    } catch {
      throw speechError();
    }
    if (signal.aborted) throw abortedError();
    if (blob.size === 0) throw speechError();

    const Ctor = globalThis.Audio;
    if (!Ctor) throw audioUnavailableError();
    const url = URL.createObjectURL(blob);
    let audio: HTMLAudioElement;
    try {
      audio = new Ctor(url);
    } catch {
      revokeObjectUrl(url);
      throw audioUnavailableError();
    }
    unaryAudio = audio;
    unaryUrl = url;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        // A unary element can report playback through the `playing` event or by
        // resolving `play()`; whichever comes first announces the start once.
        let announced = false;
        const announceStart = () => {
          if (settled || announced) return;
          announced = true;
          onStart?.();
        };
        const cleanup = () => {
          audio.onended = null;
          audio.onerror = null;
          audio.onplaying = null;
          signal.removeEventListener("abort", onAbort);
        };
        const finish = (cause?: ComposedTransportError) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (cause) reject(cause);
          else resolve();
        };
        const onAbort = () => {
          try {
            audio.pause();
          } catch {
            // Pausing a detached element is harmless.
          }
          finish(abortedError());
        };

        audio.onended = () => finish();
        audio.onerror = () => finish(speechError());
        audio.onplaying = announceStart;
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        void audio.play().then(announceStart, () => finish(speechError()));
      });
    } finally {
      if (unaryAudio === audio) {
        releaseUnaryPlayback(audio, url, revokeObjectUrl);
        unaryAudio = null;
        unaryUrl = null;
      }
    }
  }

  async function deleteStream(streamId: string, signal: AbortSignal): Promise<boolean> {
    const linked = linkSignals(signal, lifecycle.signal);
    try {
      const response = await fetch(
        `${baseUrl}/asr/stream?streamId=${encodeURIComponent(streamId)}`,
        { method: "DELETE", signal: linked.signal },
      );
      return response.ok;
    } catch {
      return false;
    } finally {
      linked.release();
    }
  }

  function emitCaption(runtime: CaptureRuntime, text: string, final: boolean): void {
    const trimmed = text.trim();
    if (!trimmed || runtime.stopped || runtime.finalizing || disposed) return;
    try {
      runtime.handlers.onCaption({ text: trimmed, itemId: runtime.itemId, final });
    } catch {
      // A hook callback must never break the relay.
    }
  }

  function notifyError(
    runtime: { handlers: ComposedCaptureHandlers },
    cause: ComposedTransportError,
  ): void {
    try {
      runtime.handlers.onError(cause);
    } catch {
      // The adapter reports the error as an event; a throwing callback is not
      // allowed to keep the microphone hot.
    }
  }

  function noteTail(runtime: CaptureRuntime): void {
    if (!runtime.finalizing || runtime.tailSeen) return;
    runtime.tailSeen = true;
    const waiter = runtime.tailWaiter;
    runtime.tailWaiter = null;
    waiter?.();
  }

  function splitLeftover(full: string, committed: string): string {
    if (!full || !committed || full === committed) return "";
    if (full.startsWith(committed)) return full.slice(committed.length).trim();
    return "";
  }

  function startNextAnswer(runtime: CaptureRuntime, committed: string): void {
    const leftover = splitLeftover(runtime.draft.trim(), committed);
    runtime.answerSeq += 1;
    runtime.itemId = `${runtime.baseId}-${runtime.answerSeq}`;
    runtime.boundary = null;
    runtime.commitSnapshot = null;
    runtime.draft = leftover;
    if (leftover) emitCaption(runtime, leftover, false);
  }

  function handleBridgeEvent(runtime: CaptureRuntime, raw: string): void {
    if (runtime.stopped || disposed) return;
    const event = parseLiveBridgeEvent(raw);

    switch (event.type) {
      case "ready": {
        const transition = nextLiveBridgeStream(runtime.streamId, runtime.ready, event.streamId);
        runtime.streamId = transition.streamId;
        const stale = liveBridgeStreamToRelease(transition);
        if (stale) {
          // A reconnect opened a new server stream; release the superseded one
          // without blocking the relay.
          void deleteStream(stale, lifecycle.signal);
        }
        if (!runtime.ready) {
          runtime.ready = true;
          const settle = runtime.settleReady;
          runtime.settleReady = null;
          clearTimer(runtime.readyTimer);
          runtime.readyTimer = null;
          settle?.(true);
        }
        return;
      }
      case "partial":
      case "transcript": {
        runtime.draft = nextDraftText(event.text, runtime.boundary);
        // A provider final segment is not necessarily a decided turn; the
        // adapter commits only the decisive final caption.
        emitCaption(runtime, runtime.draft, false);
        // A transcript can still be superseded by the final provider segment
        // that DELETE triggers. Only a `final` frame ends the finalize wait.
        return;
      }
      case "final": {
        if (runtime.finalizing) {
          runtime.commitSnapshot = runtime.draft.trim();
          noteTail(runtime);
          return;
        }
        if (!event.decisive) {
          runtime.boundary = runtime.draft;
          runtime.commitSnapshot = runtime.draft.trim();
          return;
        }
        const committed = (runtime.commitSnapshot ?? runtime.draft).trim();
        if (committed) emitCaption(runtime, committed, true);
        startNextAnswer(runtime, committed);
        noteTail(runtime);
        return;
      }
      case "error": {
        const message = sanitizeTransportMessage(event.message, LIVE_BRIDGE_FAILED_MESSAGE);
        if (!runtime.ready) {
          runtime.handshakeFailure = message;
          const settle = runtime.settleReady;
          runtime.settleReady = null;
          clearTimer(runtime.readyTimer);
          runtime.readyTimer = null;
          settle?.(false);
          return;
        }
        failCapture(runtime, "mic_failed", message, true);
        return;
      }
      default:
        // "holding" and unknown events keep the answer open.
        return;
    }
  }

  function handleSourceError(runtime: CaptureRuntime): void {
    if (runtime.stopped || runtime.failed || disposed) return;
    if (!runtime.ready) {
      runtime.handshakeFailure = LIVE_BRIDGE_CONNECT_FAILED_MESSAGE;
      const settle = runtime.settleReady;
      runtime.settleReady = null;
      clearTimer(runtime.readyTimer);
      runtime.readyTimer = null;
      settle?.(false);
      return;
    }
    // A clean server close during finalize is expected; do not turn it into a
    // visible microphone error.
    if (runtime.finalizing) return;
    failCapture(runtime, "mic_failed", LIVE_BRIDGE_FAILED_MESSAGE, true);
  }

  async function stopRuntime(runtime: CaptureRuntime, discard: boolean): Promise<void> {
    if (runtime.stopped) return;
    runtime.stopped = true;
    runtime.relayStopped = true;

    const settle = runtime.settleReady;
    runtime.settleReady = null;
    clearTimer(runtime.readyTimer);
    runtime.readyTimer = null;
    settle?.(false);

    runtime.source.onmessage = null;
    runtime.source.onerror = null;
    try {
      runtime.source.close();
    } catch {
      // Already closed.
    }

    const stopRelay = runtime.stopRelay;
    runtime.stopRelay = null;
    try {
      stopRelay?.();
    } catch {
      // The relay context may already be closed.
    }

    for (const track of runtime.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // An ended track is already stopped.
      }
    }

    const uploader = runtime.uploader;
    runtime.uploader = null;
    if (uploader) {
      try {
        await uploader.stop({ discard });
      } catch {
        // Delivery failure already reported through onFailure.
      }
    }

    if (capture === runtime) capture = null;
    // Release the server-side stream slot even when the caller discarded the
    // transcript. A discard stops this provider session just as a finalize
    // does, and the route counts a stream that received DELETE as no longer
    // live, so keeping the request here would leave the slot occupied until the
    // route's cleanup timer and a quick discard-restart cycle would 429.
    // `finalizeCapture` clears `streamId` before its own discard stop, so this
    // cannot send the same DELETE twice.
    if (runtime.streamId) {
      const streamId = runtime.streamId;
      runtime.streamId = null;
      void deleteStream(streamId, lifecycle.signal);
    }
    const waiter = runtime.tailWaiter;
    runtime.tailWaiter = null;
    waiter?.();
  }

  function failCapture(
    runtime: CaptureRuntime,
    code: string,
    message: string,
    retryable: boolean,
  ): void {
    if (runtime.stopped || runtime.failed) return;
    runtime.failed = true;
    notifyError(
      runtime,
      new ComposedTransportError(code, sanitizeTransportMessage(message, LIVE_BRIDGE_FAILED_MESSAGE), retryable),
    );
    void stopRuntime(runtime, true);
  }

  function handleUploadFailure(runtime: CaptureRuntime, reason: PcmUploadFailure): void {
    failCapture(runtime, "mic_failed", UPLOAD_FAILURE_MESSAGES[reason], true);
  }

  function waitForTail(runtime: CaptureRuntime, signal: AbortSignal): Promise<void> {
    if (runtime.tailSeen || runtime.stopped) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimer(timer);
        signal.removeEventListener("abort", onAbort);
        if (runtime.tailWaiter === done) runtime.tailWaiter = null;
      };
      const finish = (cause?: ComposedTransportError) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (cause) reject(cause);
        else resolve();
      };
      const done = () => finish();
      const onAbort = () => finish(abortedError());
      const timer = setTimeout(() => finish(), FINALIZE_TAIL_TIMEOUT_MS);
      trackTimer(timer);
      runtime.tailWaiter = done;
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function finalizeCapture(
    runtime: CaptureRuntime,
    signal: AbortSignal,
  ): Promise<CaptureTail | null> {
    if (runtime.finalizeConsumed && !runtime.finalizePromise) return null;
    if (runtime.finalizePromise) return claimTail(runtime, runtime.finalizePromise);

    const linked = linkSignals(signal, lifecycle.signal);
    runtime.finalizePromise = (async () => {
      if (runtime.stopped) return null;
      runtime.finalizing = true;
      runtime.relayStopped = true;
      const stopRelay = runtime.stopRelay;
      runtime.stopRelay = null;
      try {
        stopRelay?.();
      } catch {
        // The relay context may already be closed.
      }

      // Drain, do not discard: every spoken window must reach the provider
      // before the final transcript can contain it.
      if (runtime.uploader) {
        try {
          await runtime.uploader.stop();
        } catch {
          // A delivery failure was already surfaced through onFailure.
        }
        runtime.uploader = null;
      }

      if (linked.signal.aborted) throw abortedError();

      // A window that failed to reach the provider during the drain is missing
      // audio, and the draft may already hold words the provider heard before
      // that hole. `failCapture` has reported the microphone failure and
      // stopped this runtime, so there is no complete transcript to submit and
      // no audio left to retry: return no take at all and let recovery open a
      // fresh capture instead of committing text whose audio never arrived.
      if (runtime.failed) {
        runtime.finalizeConsumed = true;
        return null;
      }

      const tailPossible = runtime.pushedAny || runtime.draft.trim().length > 0;
      const streamId = runtime.streamId;
      if (streamId) {
        // A refused DELETE (for example `stream_unavailable` because the
        // provider already closed the stream) is not proof that the tail is
        // gone. Always make the bounded tail wait; the draft is submitted as
        // captured either way.
        await deleteStream(streamId, linked.signal);
      }
      runtime.streamId = null;

      if (tailPossible) await waitForTail(runtime, linked.signal);
      if (linked.signal.aborted) throw abortedError();

      const text = runtime.draft.trim();
      runtime.finalizeConsumed = true;
      // The transcript is the only copy the caller needs. Release the source,
      // tracks and relay now so a finalize-then-restart cycle (the adapter's
      // discardSpoken) is not rejected as capture_busy and leaks nothing.
      await stopRuntime(runtime, true);
      return text ? { text, itemId: runtime.itemId } : null;
    })().finally(() => {
      runtime.finalizePromise = null;
      linked.release();
    });

    return claimTail(runtime, runtime.finalizePromise);
  }

  async function removeTrackedStream(stream: MediaStream): Promise<void> {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // An ended track is already stopped.
      }
    }
  }

  async function resolveAsrMode(signal: AbortSignal): Promise<AsrMode> {
    const body = await requestJson(`${baseUrl}/asr/config`, { method: "GET" }, signal);
    const mode =
      body && typeof body === "object" ? (body as { mode?: unknown }).mode : undefined;
    if (mode === "stream" || mode === "batch") return mode;
    throw new ComposedTransportError(
      "asr_config",
      "The speech-recognition mode is not configured.",
      false,
    );
  }

  /**
   * Abandon a recorder generation. Its stop-time chunk belongs to the window
   * being dropped, so the generation is closed before that flush can arrive.
   */
  function discardBatchRun(run: BatchRun | null): void {
    if (!run || run.closed) return;
    run.closed = true;
    try {
      run.recorder.stop();
    } catch {
      const settle = run.settle;
      run.settle = null;
      settle?.();
    }
  }

  /**
   * Release every retained generation. A consumed or discarded take keeps no
   * audio; a refused upload keeps every generation so the retry re-sends the
   * same segments.
   */
  function clearBatchRuns(runtime: BatchRuntime): void {
    for (const run of runtime.runs) run.chunks = [];
    runtime.runs = [];
  }

  /** Stop the generation, if it is still running, and wait for its final chunk. */
  async function stopBatchRecorder(runtime: BatchRuntime): Promise<void> {
    const run = runtime.run;
    runtime.run = null;
    if (!run) return;
    if (run.recorder.state === "inactive") {
      const settle = run.settle;
      run.settle = null;
      settle?.();
      return;
    }
    const done = run.done;
    try {
      run.recorder.stop();
    } catch {
      const settle = run.settle;
      run.settle = null;
      settle?.();
    }
    if (done) {
      // A recorder that never reports its last chunk (a suspended tab, a
      // detached device) must not hold the finalize or the mute forever.
      const deadline = delay(batchStopTimeoutMs, lifecycle.signal).catch(
        () => undefined,
      );
      await Promise.race([done, deadline]);
    }
    // The final chunk is delivered before the stop event and was handled
    // above; anything after this belongs to a generation we no longer append.
    run.closed = true;
  }

  async function stopBatch(runtime: BatchRuntime): Promise<void> {
    if (runtime.stopped) {
      // A stop that arrives while a finalize is in flight still waits for its
      // teardown so the recorder and microphone cannot outlive this call.
      await runtime.finalizePromise?.catch(() => undefined);
      return;
    }
    runtime.stopped = true;
    stopBatchGateSample(runtime);
    if (batch === runtime) batch = null;
    // Let an in-flight finalize finish before the recording is released: a
    // stop that races the mute's flush must not cut the upload short.
    await runtime.finalizePromise?.catch(() => undefined);
    clearBatchRuns(runtime);
    await stopBatchRecorder(runtime);
    await removeTrackedStream(runtime.stream);
  }

  async function finalizeBatch(
    runtime: BatchRuntime,
    signal: AbortSignal,
  ): Promise<CaptureTail | null> {
    if (runtime.finalizeConsumed && !runtime.finalizePromise) return null;
    if (runtime.finalizePromise) return claimTail(runtime, runtime.finalizePromise);
    if (runtime.stopped) return null;

    const linked = linkSignals(signal, lifecycle.signal);
    runtime.finalizePromise = (async () => {
      try {
        // The trailing audio was recorded while the candidate was speaking,
        // even though muting has already invalidated the relay gate. Accept
        // that final chunk so the last words are not lost.
        runtime.finalizing = true;
        // Muting closes the gate; a late sample must not mark the trailing
        // window as contaminated after the answer has ended.
        stopBatchGateSample(runtime);
        // Batch mode has no partials: the recorded windows are transcribed
        // here, and the server's text is the single final result.
        await stopBatchRecorder(runtime);
        if (linked.signal.aborted) throw abortedError();
        // The recording is complete; release the microphone before uploading.
        await removeTrackedStream(runtime.stream);
        if (batch === runtime) batch = null;

        if (runtime.recorderLost) {
          // A hole in the take where no recorder ran. The retained bytes are
          // only the part before it (and, after a recovered retry, the part
          // after), so uploading them would hand the provider a truncated
          // answer that looks complete and commit it as one turn. Report the
          // capture as dead instead: the adapter drops this handle and offers a
          // fresh microphone, and this recording is discarded rather than
          // misrepresented. A retry cannot repair audio that was never
          // recorded, so nothing partial is submitted silently.
          runtime.finalizeConsumed = true;
          clearBatchRuns(runtime);
          notifyError(runtime, batchCaptureLostError());
          return null;
        }

        const segments = runtime.runs.filter((run) => run.chunks.length > 0);
        if (!runtime.sawActiveAudio || segments.length === 0) {
          // Nothing was recorded, so there is nothing a retry could send.
          runtime.finalizeConsumed = true;
          return null;
        }

        // One upload per recorder generation. A take that crosses an
        // interviewer playback gap has a rolled recorder, so concatenating the
        // generations would put two container streams (and a gap) in one Blob
        // that the provider may reject or only partly transcribe. The separate
        // transcripts are joined in capture order into this take's answer.
        const transcripts: string[] = [];
        for (const segment of segments) {
          const mimeType = recorderWindowMime(
            runtime.mimeType,
            segment.chunks[0]?.type,
          );
          const audioBase64 = toBase64(
            await new Blob(segment.chunks, { type: mimeType }).arrayBuffer(),
          );

          const body = await withFetch(
            `${baseUrl}/asr/batch`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ audioBase64, mimeType }),
            },
            signal,
            async (response) => {
              // A valid recording with no recognised words is silence, not a
              // microphone failure: consuming it prevents a retry from
              // re-sending the same silent audio forever. Every other refusal
              // stays retryable.
              let parsed: unknown = null;
              try {
                parsed = await response.json();
              } catch {
                parsed = null;
              }
              if (!response.ok) {
                const envelope = readErrorEnvelope(parsed);
                if (response.status === 422 && envelope.code === "no_speech") {
                  return { text: "" };
                }
                throw batchUploadError();
              }
              if (!parsed || typeof parsed !== "object") throw batchUploadError();
              return parsed as { text?: unknown };
            },
          );
          if (linked.signal.aborted) throw abortedError();

          const text = typeof body.text === "string" ? body.text.trim() : "";
          if (text) transcripts.push(text);
        }

        // Consume only after the provider accepted every segment: a failed
        // upload must leave all generations in place so a retried finalize
        // re-sends the same segments instead of losing part of the answer.
        // Re-sending an already accepted segment on retry yields the same text
        // once, because the joined result is rebuilt, never appended.
        const text = transcripts.join(" ").trim();
        runtime.finalizeConsumed = true;
        clearBatchRuns(runtime);
        return text ? { text, itemId: runtime.itemId } : null;
      } catch (cause) {
        const aborted =
          cause instanceof ComposedTransportError && cause.code === "aborted";
        if (aborted || linked.signal.aborted) {
          // A cancelled capture cannot be retried; release its audio.
          runtime.finalizeConsumed = true;
          clearBatchRuns(runtime);
          throw aborted ? cause : abortedError();
        }
        // Keep the recorded windows for the caller's retry. The error stays
        // retryable and the microphone has already been released.
        throw batchUploadError();
      } finally {
        // Only a consumed recording stops this runtime; a failed upload keeps
        // it open for another finalize().
        if (runtime.finalizeConsumed) {
          runtime.stopped = true;
          // A consumed recording must not keep the transport busy: the next
          // startCapture() after finalize has to succeed.
          if (batch === runtime) batch = null;
        }
        // Reaching this point may have skipped the early release (abort), so
        // the microphone is always released exactly once.
        await removeTrackedStream(runtime.stream);
        linked.release();
      }
    })().finally(() => {
      runtime.finalizePromise = null;
    });

    return claimTail(runtime, runtime.finalizePromise);
  }

  /** Record one gate observation for the window in progress. */
  function observeBatchGate(runtime: BatchRuntime, active: boolean): void {
    const run = runtime.run;
    if (!run || run.closed) {
      // A generation that could not be started, or was rolled without a
      // replacement, is retried from the periodic sample while the gate is
      // open. The retry may keep recording, but the audio spoken while no
      // recorder ran is already lost: `recorderLost` stays set, so finalize
      // reports the take as failed instead of uploading a partial answer.
      if (active && !runtime.stopped && !runtime.finalizing) {
        createBatchRun(runtime, true);
      }
      return;
    }
    if (run.activeAtWindowStart === null) {
      run.activeAtWindowStart = active;
      return;
    }
    if (!active) {
      run.windowSawInactive = true;
      return;
    }
    // Playback ended inside a generation that has retained no bytes yet. Roll
    // now, before the next chunk boundary, so the answer that follows is
    // recorded from an eligible generation instead of being dropped with the
    // slice that also contained the interviewer. Nothing has been retained
    // from this run, so the roll loses only playback audio.
    if (!run.activeAtWindowStart && !run.headerKept && run.chunks.length === 0) {
      if (runtime.finalizing || runtime.stopped) return;
      discardBatchRun(run);
      createBatchRun(runtime, true);
    }
  }

  /**
   * Sample the gate between chunk boundaries. Without this, a window whose
   * ends are both active but whose middle overlaps interviewer playback would
   * be kept and the interviewer's voice uploaded as the candidate's answer.
   */
  function scheduleBatchGateSample(runtime: BatchRuntime): void {
    if (runtime.stopped || runtime.finalizing || runtime.sampleTimer) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      runtime.sampleTimer = null;
      if (runtime.stopped || runtime.finalizing) return;
      observeBatchGate(runtime, runtime.handlers.isRelayActive());
      scheduleBatchGateSample(runtime);
    }, BATCH_ELIGIBILITY_SAMPLE_MS);
    runtime.sampleTimer = timer;
    timers.add(timer);
  }

  function stopBatchGateSample(runtime: BatchRuntime): void {
    if (runtime.sampleTimer === null) return;
    clearTimer(runtime.sampleTimer);
    runtime.sampleTimer = null;
  }

  /**
   * Start one recorder generation. Every retained sequence must begin with the
   * container initialisation data the browser writes into a recorder's first
   * chunk, so a generation is only ever appended to from its own first chunk.
   * When a window cannot be uploaded, the generation is rolled instead of
   * leaving a hole (see `handleBatchChunk`).
   *
   * The recorder keeps running while the gate is closed so a reopened gate is
   * noticed at the next 100 ms window boundary; only chunks of eligible windows
   * are retained, so no interviewer audio reaches the upload.
   */
  function createBatchRun(
    runtime: BatchRuntime,
    activeAtStart: boolean | null,
  ): BatchRun | null {
    if (runtime.stopped) return null;
    let recorder: MediaRecorder;
    try {
      recorder = new runtime.recorderCtor(runtime.stream);
    } catch {
      runtime.run = null;
      runtime.recorderLost = true;
      return null;
    }
    const run: BatchRun = {
      recorder,
      headerKept: false,
      closed: false,
      chunkCount: 0,
      chunks: [],
      activeAtWindowStart: activeAtStart,
      windowSawInactive: false,
      done: Promise.resolve(),
      settle: null,
    };
    run.done = new Promise<void>((resolve) => {
      run.settle = resolve;
    });
    recorder.ondataavailable = (event: BlobEvent) => {
      handleBatchChunk(runtime, run, event);
    };
    recorder.onstop = () => {
      const settle = run.settle;
      run.settle = null;
      settle?.();
    };
    try {
      // Flush while recording so a window contaminated by playback is only as
      // long as one timeslice, not the whole answer.
      recorder.start(BATCH_CHUNK_TIMESLICE_MS);
    } catch {
      run.closed = true;
      const settle = run.settle;
      run.settle = null;
      settle?.();
      runtime.run = null;
      runtime.recorderLost = true;
      return null;
    }
    runtime.run = run;
    return run;
  }

  function handleBatchChunk(
    runtime: BatchRuntime,
    run: BatchRun,
    event: BlobEvent,
  ): void {
    if (run.closed) return;
    if (runtime.stopped && !runtime.finalizing) return;
    if (!event.data || event.data.size === 0) return;
    run.chunkCount += 1;

    const activeNow = runtime.handlers.isRelayActive();
    const previous = run.activeAtWindowStart;
    // The first window begins before the adapter activates this generation,
    // so it has no trustworthy start sample: keep it when it ends active, and
    // keep it at finalize because unmuting then muting before the first
    // recorder tick is a real answer, not silence.
    const startedActive = previous ?? (runtime.finalizing ? true : activeNow);
    // On mute the gate is already false when the trailing flush arrives, but
    // the window it covers started while the candidate was still speaking.
    const candidateEligible = runtime.finalizing
      ? startedActive
      : activeNow && startedActive;
    // A generation may only be appended to from its own first chunk, which
    // carries the initialisation data. A later chunk without it would upload a
    // headerless stream.
    const eligible =
      candidateEligible &&
      !run.windowSawInactive &&
      (run.chunkCount === 1 || run.headerKept);
    if (eligible) {
      if (run.chunks.length === 0) runtime.runs.push(run);
      run.chunks.push(event.data);
      run.headerKept = true;
      runtime.sawActiveAudio = true;
    } else if (!runtime.finalizing && activeNow) {
      // The gate is open, so the answer may already have resumed. Rolling here
      // keeps the retained stream header-first: the dropped window is not
      // skipped inside a live generation, a fresh one starts with its own
      // header. The same 100 ms resolution is kept, only the encoder restarts.
      // If that replacement cannot start, the generation is marked lost and
      // finalize reports it rather than uploading the bytes before the hole.
      discardBatchRun(run);
      createBatchRun(runtime, activeNow);
      return;
    }
    // The chunk closes this window and opens the next one.
    run.activeAtWindowStart = activeNow;
    run.windowSawInactive = false;
  }

  async function startBatchCapture(
    handlers: ComposedCaptureHandlers,
    signal: AbortSignal,
    stream: MediaStream,
  ): Promise<ComposedCaptureSession> {
    const Ctor = globalThis.MediaRecorder;
    if (!Ctor) {
      await removeTrackedStream(stream);
      throw batchUnavailableError();
    }

    const runtime: BatchRuntime = {
      handlers,
      stream,
      recorderCtor: Ctor,
      run: null,
      mimeType: "",
      runs: [],
      recorderLost: false,
      sawActiveAudio: false,
      stopped: false,
      finalizing: false,
      sampleTimer: null,
      finalizeConsumed: false,
      finalizePromise: null,
      tailDelivered: false,
      itemId: `${newCaptureId()}-0`,
    };

    // The first generation starts before the adapter activates this capture
    // generation, so its first window ends before any trustworthy start sample
    // exists; that window is still kept when it belongs to the answer.
    const first = createBatchRun(runtime, null);
    if (!first) {
      await removeTrackedStream(stream);
      throw batchUnavailableError();
    }
    runtime.mimeType = recorderWindowMime(first.recorder.mimeType, undefined);
    batch = runtime;

    // The adapter activates this capture generation only after startCapture()
    // resolves, so a sample taken now always reads inactive. Probe once the
    // current task has run: that sample is the gate at the start of the first
    // window and proves whether the candidate was eligible while it recorded.
    const probe = setTimeout(() => {
      timers.delete(probe);
      if (runtime.stopped || disposed) return;
      observeBatchGate(runtime, handlers.isRelayActive());
    }, 0);
    timers.add(probe);
    scheduleBatchGateSample(runtime);

    return {
      finalize: ({ signal: finalizeSignal }) => finalizeBatch(runtime, finalizeSignal),
      stop: () => stopBatch(runtime),
    };
  }

  async function startCapture(
    handlers: ComposedCaptureHandlers,
    options: { signal: AbortSignal },
  ): Promise<ComposedCaptureSession> {
    ensureUsable();
    if (capture || batch) {
      throw new ComposedTransportError(
        "capture_busy",
        "The microphone is already active.",
        false,
      );
    }
    if (options.signal.aborted) throw abortedError();

    await bindGeneration();

    const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      throw new ComposedTransportError(
        "mic_failed",
        "Live transcription is not available in this browser.",
        false,
      );
    }

    let stream: MediaStream;
    try {
      const audio: MediaTrackConstraints | true = micDeviceId
        ? { deviceId: { exact: micDeviceId } }
        : true;
      stream = await mediaDevices.getUserMedia({ audio });
    } catch {
      throw new ComposedTransportError(
        "mic_failed",
        "The microphone could not be started. Allow microphone access and try again.",
        true,
      );
    }

    if (disposed || options.signal.aborted) {
      await removeTrackedStream(stream);
      throw disposed ? disposedError() : abortedError();
    }

    let mode: AsrMode;
    try {
      mode = await resolveAsrMode(options.signal);
    } catch (cause) {
      await removeTrackedStream(stream);
      throw cause;
    }

    if (disposed || options.signal.aborted) {
      await removeTrackedStream(stream);
      throw disposed ? disposedError() : abortedError();
    }

    if (mode === "batch") {
      const session = await startBatchCapture(handlers, options.signal, stream);
      if (disposed) {
        await session.stop();
        throw disposedError();
      }
      return session;
    }

    let source: EventSource;
    try {
      source = new EventSource(`${baseUrl}/asr/stream`);
    } catch {
      await removeTrackedStream(stream);
      throw new ComposedTransportError(
        "mic_failed",
        "Live transcription could not connect. Check your connection and try again.",
        true,
      );
    }

    const baseId = newCaptureId();
    const runtime: CaptureRuntime = {
      handlers,
      stream,
      source,
      uploader: null,
      stopRelay: null,
      streamId: null,
      ready: false,
      stopped: false,
      relayStopped: false,
      finalizing: false,
      draft: "",
      boundary: null,
      commitSnapshot: null,
      itemId: `${baseId}-0`,
      baseId,
      answerSeq: 0,
      pushedAny: false,
      failed: false,
      readyTimer: null,
      settleReady: null,
      handshakeFailure: LIVE_BRIDGE_TIMEOUT_MESSAGE,
      tailSeen: false,
      tailWaiter: null,
      finalizeConsumed: false,
      finalizePromise: null,
      tailDelivered: false,
    };
    capture = runtime;

    const readyPromise = new Promise<boolean>((resolve) => {
      runtime.settleReady = (ready) => resolve(ready);
      runtime.readyTimer = setTimeout(() => {
        runtime.readyTimer = null;
        runtime.handshakeFailure = LIVE_BRIDGE_TIMEOUT_MESSAGE;
        const settle = runtime.settleReady;
        runtime.settleReady = null;
        settle?.(false);
      }, READY_TIMEOUT_MS);
      trackTimer(runtime.readyTimer);
    });

    // A caller that aborts while the handshake is pending must not be handed
    // a capture session when `ready` arrives later.
    const abortHandshake = () => {
      const settle = runtime.settleReady;
      if (!settle) return;
      runtime.settleReady = null;
      clearTimer(runtime.readyTimer);
      runtime.readyTimer = null;
      settle(false);
    };
    if (options.signal.aborted) abortHandshake();
    else options.signal.addEventListener("abort", abortHandshake, { once: true });

    source.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") handleBridgeEvent(runtime, event.data);
    };
    source.onerror = () => handleSourceError(runtime);

    const ready = await readyPromise;
    options.signal.removeEventListener("abort", abortHandshake);
    if (disposed || options.signal.aborted) {
      await stopRuntime(runtime, true);
      throw disposed ? disposedError() : abortedError();
    }
    if (runtime.stopped) {
      throw new ComposedTransportError(
        "mic_failed",
        sanitizeTransportMessage(runtime.handshakeFailure, LIVE_BRIDGE_CONNECT_FAILED_MESSAGE),
        true,
      );
    }
    if (!ready) {
      await stopRuntime(runtime, true);
      throw new ComposedTransportError(
        "mic_failed",
        sanitizeTransportMessage(runtime.handshakeFailure, LIVE_BRIDGE_TIMEOUT_MESSAGE),
        true,
      );
    }

    const uploader = createBoundedPcmUploader({
      upload: (base64, uploadSignal) => {
        const streamId = runtime.streamId;
        if (!streamId) return Promise.resolve();
        return fetch(
          `${baseUrl}/asr/stream?streamId=${encodeURIComponent(streamId)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ streamId, audioBase64: base64 }),
            signal: uploadSignal,
          },
        ).then(assertPcmUploadOk);
      },
      onFailure: (reason) => handleUploadFailure(runtime, reason),
      merge: mergePcmBase64,
    });
    runtime.uploader = uploader;
    try {
      runtime.stopRelay = startPcmRelay(
        stream,
        (base64) => {
          if (runtime.stopped || runtime.relayStopped || disposed) return;
          if (!runtime.handlers.isRelayActive()) return;
          runtime.pushedAny = true;
          uploader.push(base64);
        },
        {
          isActive: () =>
            !runtime.stopped &&
            !runtime.relayStopped &&
            !disposed &&
            runtime.handlers.isRelayActive(),
        },
      );
    } catch {
      // A relay that cannot open (for example Web Audio setup failed) must not
      // hold the microphone or the registered runtime: the caller has no
      // session to stop and the next attempt would fail as capture_busy.
      await stopRuntime(runtime, true);
      throw new ComposedTransportError(
        "mic_failed",
        "The microphone could not be started. Allow microphone access and try again.",
        true,
      );
    }

    return {
      finalize: ({ signal }) => finalizeCapture(runtime, signal),
      stop: () => stopRuntime(runtime, true),
    };
  }

  async function open(
    input: ComposedOpenInput,
    { signal }: { signal: AbortSignal },
  ): Promise<ComposedOpening> {
    // The planner server turn already composes the greeting and first
    // question, so the caller's greeting/name/ready flag are unused.
    void input;
    ensureUsable();
    openingError = null;
    const run = (async (): Promise<ComposedOpening> => {
      await bindGeneration();
      const body = await requestJson(
        `${baseUrl}/turn`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: [] }),
        },
        signal,
      );
      const result = readAgentResult(body);
      history = [{ role: "agent", content: result.reply }];
      if (result.ready) {
        try {
          // The opening is a server turn too: a model that fills every plan
          // field on the greeting must report its ready result exactly like
          // submitTurn, so the room can start completion immediately.
          onResult?.(result);
        } catch {
          // Ignore observer failures.
        }
      }
      return { utterances: [{ text: result.reply }] };
    })();
    // `gate` never rejects: a racing submit awaits it and then rethrows the
    // stored error, so the opener's own rejection is the only one observed by
    // the caller and no unhandled rejection is created.
    const gate = run.then(
      () => undefined,
      (error: unknown) => {
        openingError = error;
      },
    );
    opening = gate;
    try {
      return await run;
    } finally {
      // Only a newer open may clear the current gate.
      if (opening === gate) opening = null;
    }
  }

  async function submitTurn(
    input: ComposedTurnInput,
    { signal }: { signal: AbortSignal },
  ): Promise<ComposedReply> {
    ensureUsable();
    const text = input.text.trim();
    if (!text) {
      throw new ComposedTransportError("empty_turn", "That answer was empty.", false);
    }

    // The planner's `/turn` route is stateless and its strict body accepts only
    // `{messages}`. The adapter's key is therefore applied here (and sent as a
    // header) so a retry of the same attempt cannot append the answer twice.
    if (lastTurn && lastTurn.key === input.idempotencyKey) {
      return {
        utterances: lastTurn.reply.utterances.map((utterance) => ({ ...utterance })),
        endCall: lastTurn.reply.endCall,
      };
    }

    // A typed submit can start while the opening greeting is still in flight.
    // Wait for it so the greeting is already at the front of `history` and the
    // answer is appended after it, instead of racing an assignment that would
    // erase the answer from the next model request. If the opening failed,
    // reject with its error: the caller keeps the draft for a retry rather
    // than posting an answer with no interview context.
    if (opening) await raceAbort(opening, signal);
    if (openingError) throw openingError;

    const messages: ChatMessage[] = [...history, { role: "candidate", content: text }];
    await bindGeneration();
    const body = await requestJson(
      `${baseUrl}/turn`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": safeIdempotencyKey(input.idempotencyKey),
        },
        body: JSON.stringify({ messages }),
      },
      signal,
    );
    const result = readAgentResult(body);
    history = [...messages, { role: "agent", content: result.reply }];
    const reply: ComposedReply = {
      utterances: [{ text: result.reply }],
      endCall: result.ready,
    };
    lastTurn = { key: input.idempotencyKey, reply };
    try {
      // The page observes this to keep the structured config (reply shape
      // drops it). It is a notification only: a throwing observer must never
      // fail the turn or stop the reply from being spoken.
      onResult?.(result);
    } catch {
      // Ignore observer failures.
    }
    return {
      utterances: reply.utterances.map((utterance) => ({ ...utterance })),
      endCall: reply.endCall,
    };
  }

  async function speak(
    utterance: ComposedUtterance,
    { signal, onStart }: { signal: AbortSignal; onStart?: () => void },
  ): Promise<void> {
    ensureUsable();
    const text = utterance.text.trim();
    if (!text) return;

    // One utterance produces one start edge, whether the stream or the unary
    // fallback plays it.
    let started = false;
    const markStarted = () => {
      if (started) return;
      started = true;
      onStart?.();
    };

    const speechGenerationId = await bindGeneration();
    const linked = linkSignals(signal, lifecycle.signal);
    const token = ++playbackToken;
    const isCurrent = () =>
      !disposed && token === playbackToken && !linked.signal.aborted;

    try {
      if (linked.signal.aborted) throw abortedError();
      const speech = await raceAbort(
        requestComposedSpeech(speechGenerationId, text, isCurrent),
        linked.signal,
      );
      if (!speech) {
        if (linked.signal.aborted || disposed) throw abortedError();
        throw speechError();
      }
      if (!isCurrent()) throw abortedError();

      if (speech.mode === "stream") {
        try {
          await playComposedStream({
            body: speech.body,
            isCurrent,
            // `playComposedStream`'s setSpeaking edges bracket the playback
            // call, but its true edge fires before the first PCM chunk is
            // scheduled. The start is reported from the player itself, after
            // the first buffer is scheduled.
            play: (body) => playPcm(body, linked.signal, markStarted),
            setSpeaking: () => {},
          });
        } catch (cause) {
          if (cause instanceof ComposedTransportError) throw cause;
          throw speechError();
        }
      } else {
        await playUnary(speech.response, linked.signal, markStarted);
      }
    } finally {
      linked.release();
    }
  }

  async function speakClosing(closing: string): Promise<void> {
    ensureUsable();
    const text = closing.trim();
    if (!text) return;
    await bindGeneration();
    const response = await withFetch(
      `${baseUrl}/tts`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      },
      lifecycle.signal,
      (value) => value,
    );
    if (!response.ok) {
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      throw errorFromResponse(response.status, body);
    }
    await playUnary(response, lifecycle.signal);
  }

  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    disposed = true;
    lifecycle.abort();
    stopPlayback();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();

    const context = playbackContext;
    playbackContext = null;
    const runtime = capture;
    const batchRuntime = batch;
    batch = null;
    disposePromise = (async () => {
      if (context && context.state !== "closed") {
        try {
          await context.close();
        } catch {
          // A context the browser already closed is released.
        }
      }
      if (runtime) await stopRuntime(runtime, true);
      if (batchRuntime) await stopBatch(batchRuntime);
    })();
    return disposePromise;
  }

  return {
    open,
    submitTurn,
    speak,
    startCapture,
    speakClosing,
    dispose,
  };
}
