/**
 * Interviewer composed transport: the invitation-token HTTP surface for the
 * shared composed conversation adapter.
 *
 * This file owns every wire detail of the candidate interview room:
 * - POST /opening creates (or re-reads) the stored opening question.
 * - POST /turns submits one candidate answer with its idempotency key.
 * - POST /tts/stream plays a persisted interviewer row as streamed PCM.
 * - GET /asr/config selects streaming or batch recognition.
 * - the /asr/stream SSE + PCM relay runs continuous recognition, with PUT
 *   speaking control while the interviewer's voice plays and DELETE on stop.
 * - POST /transcribe handles the batch-recognition mode.
 *
 * The adapter never sees a route, a provider or a model id. Nothing below
 * branches on the voice provider: the interviewer route already resolved the
 * configured provider and either returned inline audio or named the persisted
 * row the streamed route may speak.
 *
 * Closing ownership: the server persists the interview and speaks its own
 * terminal line, so this transport deliberately has no `speakClosing`. The
 * composed adapter treats a missing `speakClosing` as the server-owned mode;
 * implementing one here would make the browser say a second goodbye.
 */

import { createOrderedWindowDeliverer, recorderWindowMime, startPcmRelay } from "@/lib/interview/audio-capture";
import {
  LIVE_BRIDGE_CONNECT_FAILED_MESSAGE,
  LIVE_BRIDGE_FAILED_MESSAGE,
  LIVE_BRIDGE_TIMEOUT_MESSAGE,
  liveBridgeStreamToRelease,
  nextLiveBridgeStream,
  parseLiveBridgeEvent,
  type LiveBridgeEvent,
} from "@/lib/interview/interview-room/live-bridge";
import {
  assertPcmUploadOk,
  createBoundedPcmUploader,
  mergePcmBase64,
  type BoundedPcmUploader,
  type PcmUploadFailure,
} from "@/lib/interview/interview-room/pcm-upload";
import {
  ComposedTransportError,
  type ComposedCaptureHandlers,
  type ComposedCaptureSession,
  type ComposedHistoryTurn,
  type ComposedOpening,
  type ComposedReply,
  type ComposedTransport,
  type ComposedTurnInput,
  type ComposedUtterance,
} from "../adapters/composed";

/** Browser event source surface the bridge needs (EventSource satisfies it). */
export type InterviewerEventSource = Pick<
  EventSource,
  "addEventListener" | "removeEventListener" | "close"
>;

/** Streamed or inline speech instruction carried on a composed utterance. */
export type InterviewerSpeech =
  | { kind: "streamed"; sequenceNumber: number }
  | { kind: "inline"; base64: string; mimeType: string }
  | { kind: "silent" };

/** One persisted transcript row the transport needs to understand. */
export interface InterviewerTranscriptMessage {
  sequenceNumber: number;
  speakerType: string;
  messageKind: string;
  contentText: string;
  captionItemId?: string | null;
  assessmentUnitId?: string | null;
}

interface TurnBody {
  messages?: unknown;
  endCall?: unknown;
  audioBase64?: unknown;
  audioMimeType?: unknown;
  deferredInterviewerSequenceNumber?: unknown;
}

export interface InterviewerComposedTransportOptions {
  token: string;
  /** Test seam; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Test seam; defaults to the browser `EventSource`. */
  createEventSource?: (url: string) => InterviewerEventSource;
  /** Test seam; defaults to microphone access through `getUserMedia`. */
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  /** Test seam; defaults to `startPcmRelay`. */
  startRelay?: (
    stream: MediaStream,
    onPcm: (base64: string) => void,
    options: { isActive?: () => boolean },
  ) => () => void;
  /** Test seam; defaults to a Web Audio PCM player. */
  playPcm?: (
    body: ReadableStream<Uint8Array>,
    options: { signal: AbortSignal; onStart: () => void },
  ) => Promise<void>;
  /** Test seam; defaults to an `Audio` element for inline audio. */
  playAudioBase64?: (
    base64: string,
    mimeType: string,
    options: { signal: AbortSignal; onStart: () => void },
  ) => Promise<void>;
  /** Test seam for transcript line identity; defaults to `crypto.randomUUID`. */
  createItemId?: () => string;
  /** How long the bridge may take to report `ready`. */
  readyTimeoutMs?: number;
  /** Bound for draining uploads and waiting for the server's final transcript. */
  finalizeTimeoutMs?: number;
}

const DEFAULT_READY_TIMEOUT_MS = 12_000;
const DEFAULT_FINALIZE_TIMEOUT_MS = 5_000;
const SPEAKING_REPORT_TIMEOUT_MS = 1_500;
const BATCH_WINDOW_MS = 5_000;
const PCM_SAMPLE_RATE = 24_000;

const LONG_TOKEN = /[A-Za-z0-9_-]{32,}/g;
const URL_PATTERN = /https?:\/\/\S+/gi;
const API_PATH_PATTERN = /\/api\/\S+/gi;
const NON_ASCII = /[^\x20-\x7e]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/**
 * Make a server-provided string safe to show. It must never carry a token, a
 * signed URL or control characters, and the visible text stays ASCII.
 */
export function redactInterviewerMessage(value: string): string {
  return value
    .replace(URL_PATTERN, "[url]")
    .replace(API_PATH_PATTERN, "[path]")
    .replace(LONG_TOKEN, "[redacted]")
    .replace(CONTROL_CHARS, " ")
    .replace(NON_ASCII, "?")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function safeMessage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = redactInterviewerMessage(value);
  return cleaned.length > 0 ? cleaned : null;
}

function abortedError(): ComposedTransportError {
  return new ComposedTransportError(
    "aborted",
    "The interview request was cancelled.",
    false,
  );
}

function disposedError(): ComposedTransportError {
  return new ComposedTransportError(
    "disposed",
    "The conversation is no longer available.",
    false,
  );
}

function networkError(): ComposedTransportError {
  return new ComposedTransportError(
    "network_error",
    "The interviewer service could not be reached. Check your connection.",
    true,
  );
}

function httpError(status: number, serverMessage: string | null): ComposedTransportError {
  if (status === 401) {
    return new ComposedTransportError(
      "unauthorized",
      "Your interview session is no longer valid.",
      false,
    );
  }
  if (status === 403) {
    return new ComposedTransportError(
      "forbidden",
      "This interview link cannot be used.",
      false,
    );
  }
  if (status === 404) {
    return new ComposedTransportError(
      "not_found",
      "This interview link is no longer available.",
      false,
    );
  }
  if (status === 409) {
    return new ComposedTransportError(
      "conflict",
      serverMessage ?? "The interview is not ready for that action.",
      true,
    );
  }
  if (status === 422) {
    return new ComposedTransportError(
      "not_available",
      serverMessage ?? "That interview action is not available.",
      false,
    );
  }
  if (status === 429) {
    return new ComposedTransportError(
      "busy",
      "The interview is busy. Try again in a moment.",
      true,
    );
  }
  if (status >= 500) {
    return new ComposedTransportError(
      "server_error",
      "The interviewer service is unavailable. Try again.",
      true,
    );
  }
  return new ComposedTransportError(
    "request_failed",
    serverMessage ?? "The interview request was rejected.",
    true,
  );
}

function isTranscriptMessage(value: unknown): value is InterviewerTranscriptMessage {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.sequenceNumber === "number" &&
    typeof row.speakerType === "string" &&
    typeof row.messageKind === "string" &&
    typeof row.contentText === "string"
  );
}

function messagesOf(body: TurnBody): InterviewerTranscriptMessage[] {
  return Array.isArray(body.messages) ? body.messages.filter(isTranscriptMessage) : [];
}

function deferredOf(body: TurnBody): number | null | undefined {
  if (!("deferredInterviewerSequenceNumber" in body)) return undefined;
  const value = body.deferredInterviewerSequenceNumber;
  if (value === null) return null;
  return typeof value === "number" ? value : undefined;
}

function inlineAudioOf(body: TurnBody): { base64: string; mimeType: string } | null {
  if (typeof body.audioBase64 !== "string" || body.audioBase64.length === 0) return null;
  return {
    base64: body.audioBase64,
    mimeType:
      typeof body.audioMimeType === "string" && body.audioMimeType.length > 0
        ? body.audioMimeType
        : "audio/mpeg",
  };
}

function findMessage(
  messages: readonly InterviewerTranscriptMessage[],
  sequenceNumber: number,
): InterviewerTranscriptMessage | null {
  return (
    messages.find(
      (message) =>
        message.sequenceNumber === sequenceNumber &&
        message.speakerType === "interviewer",
    ) ?? null
  );
}

function speechFor(
  message: InterviewerTranscriptMessage,
  messages: readonly InterviewerTranscriptMessage[],
  body: TurnBody,
  eligible: number | null | undefined,
): InterviewerSpeech {
  const inline = inlineAudioOf(body);
  const tail = messages[messages.length - 1];
  if (inline && tail?.sequenceNumber === message.sequenceNumber) {
    return { kind: "inline", base64: inline.base64, mimeType: inline.mimeType };
  }
  if (eligible === null) return { kind: "silent" };
  if (inline) {
    // The route only returns inline audio for the reply that is still the tail.
    // If it is not this row, speaking the row would play the wrong voice.
    return { kind: "silent" };
  }
  return { kind: "streamed", sequenceNumber: message.sequenceNumber };
}

function utteranceFor(
  message: InterviewerTranscriptMessage,
  speech: InterviewerSpeech,
): ComposedUtterance {
  return {
    text: message.contentText,
    itemId: message.captionItemId ?? String(message.sequenceNumber),
    ...(message.assessmentUnitId ? { unitId: message.assessmentUnitId } : {}),
    speech,
  };
}

/**
 * The reload path returns the transcript the candidate already saw. Speaker
 * labels and ids come from the persisted rows; the caller renders these turns
 * without speaking them or posting them again.
 */
function historyOf(body: TurnBody): ComposedHistoryTurn[] {
  return messagesOf(body)
    .filter(
      (message) =>
        message.speakerType === "candidate" || message.speakerType === "interviewer",
    )
    .sort((left, right) => left.sequenceNumber - right.sequenceNumber)
    .map((message) => ({
      speaker: message.speakerType === "candidate" ? "candidate" : "interviewer",
      text: message.contentText,
      ...(message.captionItemId ? { itemId: message.captionItemId } : {}),
    }));
}

/**
 * The opening route returns the stored transcript. The only line this transport
 * may speak is the one the server names; an explicit null means the opening was
 * already consumed (for example on a reload after the first answer) and must not
 * be replayed. A legacy response without the field falls back to the stored
 * primary question only while it is still the transcript tail.
 */
function openingUtterances(body: TurnBody): ComposedUtterance[] {
  const messages = messagesOf(body);
  const eligible = deferredOf(body);
  if (eligible === null) return [];
  if (typeof eligible === "number") {
    const message = findMessage(messages, eligible);
    return message ? [utteranceFor(message, speechFor(message, messages, body, eligible))] : [];
  }
  const tail = messages[messages.length - 1];
  if (!tail || tail.speakerType !== "interviewer" || tail.messageKind !== "primary_question") {
    return [];
  }
  return [utteranceFor(tail, speechFor(tail, messages, body, undefined))];
}

/**
 * The reply rows come from the same full transcript snapshot as the turn.
 * `deferredInterviewerSequenceNumber` is authoritative: a number names the exact
 * row, null suppresses audio for a superseded closing acknowledgement, and an
 * absent field is the legacy tail fallback. Text is still emitted for a
 * suppressed row so the transcript never loses what the interviewer said.
 */
function replyUtterances(body: TurnBody): ComposedUtterance[] {
  const messages = messagesOf(body);
  const eligible = deferredOf(body);
  const interviewer = messages.filter((message) => message.speakerType === "interviewer");
  if (interviewer.length === 0) return [];
  if (typeof eligible === "number") {
    const named = findMessage(messages, eligible);
    return named ? [utteranceFor(named, speechFor(named, messages, body, eligible))] : [];
  }
  const tail = interviewer[interviewer.length - 1];
  if (!tail) return [];
  return [utteranceFor(tail, speechFor(tail, messages, body, eligible))];
}

function readSpeech(value: unknown): InterviewerSpeech | null {
  if (!value || typeof value !== "object") return null;
  const speech = value as Record<string, unknown>;
  if (speech.kind === "silent") return { kind: "silent" };
  if (speech.kind === "streamed" && typeof speech.sequenceNumber === "number") {
    return { kind: "streamed", sequenceNumber: speech.sequenceNumber };
  }
  if (
    speech.kind === "inline" &&
    typeof speech.base64 === "string" &&
    typeof speech.mimeType === "string"
  ) {
    return { kind: "inline", base64: speech.base64, mimeType: speech.mimeType };
  }
  return null;
}

function captureFailureMessage(reason: PcmUploadFailure): string {
  if (reason === "overflow") {
    return "Live transcription fell behind, so the microphone was turned off. Turn it on again to continue.";
  }
  if (reason === "timeout") {
    return "Live audio upload took too long, so the microphone was turned off. Turn it on again to continue.";
  }
  return "Live audio could not be sent, so the microphone was turned off. Turn it on again to continue.";
}

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  try {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // A track that is already ended still releases the rest.
      }
    }
  } catch {
    // A fake or already-released stream must not block teardown.
  }
}

function bufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function blobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then(bufferToBase64);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener("abort", done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Create the interviewer transport for one invitation token. Every request is
 * token-scoped; no account session is read or sent.
 */
export function createInterviewerComposedTransport(
  options: InterviewerComposedTransportOptions,
): ComposedTransport {
  const fetchImpl = options.fetchImpl ?? fetch;
  const createEventSource =
    options.createEventSource ?? ((url: string) => new EventSource(url));
  const getUserMedia =
    options.getUserMedia ??
    ((constraints: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(constraints));
  const startRelay = options.startRelay ?? startPcmRelay;
  const createItemId = options.createItemId ?? (() => globalThis.crypto.randomUUID());
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const finalizeTimeoutMs = options.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS;
  const baseUrl = `/api/v1/interviews/invitations/${encodeURIComponent(options.token)}`;

  const controllers = new Set<AbortController>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const deletedStreams = new Set<string>();
  const activeAudioElements = new Set<HTMLAudioElement>();
  const activePcmSources = new Set<AudioBufferSourceNode>();
  /** Settle a finalize that is waiting for the bridge's SSE close on dispose. */
  const closedWaiters = new Set<() => void>();

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let activeCapture: ComposedCaptureSession | null = null;
  let activeBridge: { streamId: string; eventSource: InterviewerEventSource } | null = null;
  let speakingSequence = 0;
  let desiredSpeaking: boolean | null = null;
  let speakingChain: Promise<void> = Promise.resolve();
  let audioContext: AudioContext | null = null;

  function schedule(task: () => void, ms: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      timers.delete(timer);
      task();
    }, ms);
    timers.add(timer);
    return timer;
  }

  function clearScheduled(timer: ReturnType<typeof setTimeout>): void {
    if (timers.delete(timer)) clearTimeout(timer);
  }

  function newController(external: AbortSignal): AbortController {
    const controller = new AbortController();
    controllers.add(controller);
    const onAbort = () => controller.abort();
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onAbort, { once: true });
    // The listener is released when the controller is released below.
    controller.signal.addEventListener(
      "abort",
      () => external.removeEventListener("abort", onAbort),
      { once: true },
    );
    return controller;
  }

  function releaseController(controller: AbortController): void {
    controllers.delete(controller);
    if (!controller.signal.aborted) controller.abort();
  }

  function trackedTimeout<T>(
    promise: Promise<T>,
    ms: number,
  ): Promise<{ timedOut: boolean; value?: T }> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = schedule(() => {
        if (settled) return;
        settled = true;
        resolve({ timedOut: true });
      }, ms);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearScheduled(timer);
          resolve({ timedOut: false, value });
        },
        () => {
          if (settled) return;
          settled = true;
          clearScheduled(timer);
          resolve({ timedOut: false });
        },
      );
    });
  }

  async function readServerMessage(response: Response): Promise<string | null> {
    try {
      const raw = await response.text();
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const direct = safeMessage(parsed.message);
      if (direct) return direct;
      const error = parsed.error;
      if (error && typeof error === "object") {
        return safeMessage((error as Record<string, unknown>).message);
      }
      return null;
    } catch {
      return null;
    }
  }

  async function requestJson<T>(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
  ): Promise<T> {
    if (disposed) throw disposedError();
    if (signal.aborted) throw abortedError();
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { ...init, signal });
    } catch {
      if (signal.aborted || disposed) throw abortedError();
      throw networkError();
    }
    if (!response.ok) throw httpError(response.status, await readServerMessage(response));
    try {
      return (await response.json()) as T;
    } catch {
      throw new ComposedTransportError(
        "bad_response",
        "The interviewer service returned an unreadable reply.",
        true,
      );
    }
  }

  async function deleteStream(streamId: string): Promise<void> {
    if (deletedStreams.has(streamId)) return;
    deletedStreams.add(streamId);
    // The DELETE is best-effort teardown: a bridge that never answers must not
    // keep mute or disposal pending. Local resources are released by the
    // caller regardless of the outcome.
    const controller = new AbortController();
    controllers.add(controller);
    const timer = schedule(() => controller.abort(), finalizeTimeoutMs);
    try {
      await fetchImpl(`${baseUrl}/asr/stream?streamId=${encodeURIComponent(streamId)}`, {
        method: "DELETE",
        signal: controller.signal,
      });
    } catch {
      // The bridge may already be gone; teardown must still complete.
    } finally {
      clearScheduled(timer);
      controllers.delete(controller);
    }
  }

  function queueSpeaking(speaking: boolean): Promise<void> {
    desiredSpeaking = speaking;
    const bridge = activeBridge;
    if (!bridge) return Promise.resolve();
    const sequence = (speakingSequence += 1);
    const streamId = bridge.streamId;
    speakingChain = speakingChain.then(async () => {
      const controller = new AbortController();
      const timer = schedule(() => controller.abort(), SPEAKING_REPORT_TIMEOUT_MS);
      try {
        await fetchImpl(`${baseUrl}/asr/stream`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ streamId, speaking, sequence }),
          signal: controller.signal,
        });
      } catch {
        // Speaking control is advisory; never let it break playback.
      } finally {
        clearScheduled(timer);
      }
    });
    return speakingChain;
  }

  async function httpFailure(response: Response): Promise<ComposedTransportError> {
    return httpError(response.status, await readServerMessage(response));
  }

  function ensureAudioContext(): AudioContext | null {
    if (typeof AudioContext === "undefined") return null;
    if (!audioContext) audioContext = new AudioContext();
    return audioContext;
  }

  /** Default streamed PCM playback: schedule 24 kHz mono 16-bit chunks. */
  async function defaultPlayPcm(
    body: ReadableStream<Uint8Array>,
    playback: { signal: AbortSignal; onStart: () => void },
  ): Promise<void> {
    const context = ensureAudioContext();
    if (!context) {
      void body.cancel().catch(() => undefined);
      throw new Error("Audio playback is not supported in this environment.");
    }
    if (context.state === "suspended") await context.resume().catch(() => undefined);
    if (context.state !== "running") {
      void body.cancel().catch(() => undefined);
      return;
    }

    const reader = body.getReader();
    const sources: AudioBufferSourceNode[] = [];
    let leftover: Uint8Array | null = null;
    let reportedStart = false;
    let nextTime = context.currentTime;

    const stopSources = () => {
      for (const source of sources) {
        try {
          source.stop();
        } catch {
          // A source that has already ended is fine.
        }
      }
    };
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
      stopSources();
    };
    playback.signal.addEventListener("abort", onAbort, { once: true });

    try {
      for (;;) {
        if (playback.signal.aborted) return;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let bytes = value;
        if (leftover) {
          const merged = new Uint8Array(leftover.byteLength + value.byteLength);
          merged.set(leftover, 0);
          merged.set(value, leftover.byteLength);
          bytes = merged;
          leftover = null;
        }
        if (bytes.byteLength % 2 !== 0) {
          leftover = bytes.slice(bytes.byteLength - 1);
          bytes = bytes.subarray(0, bytes.byteLength - 1);
        }
        if (bytes.byteLength === 0) continue;

        const samples = new Int16Array(
          bytes.buffer,
          bytes.byteOffset,
          Math.floor(bytes.byteLength / 2),
        );
        const audioBuffer = context.createBuffer(1, samples.length, PCM_SAMPLE_RATE);
        const channel = audioBuffer.getChannelData(0);
        for (let index = 0; index < samples.length; index += 1) {
          channel[index] = samples[index]! / 32768;
        }
        const source = context.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(context.destination);
        sources.push(source);
        activePcmSources.add(source);
        source.onended = () => {
          activePcmSources.delete(source);
          const index = sources.indexOf(source);
          if (index >= 0) sources.splice(index, 1);
        };
        const startAt = Math.max(context.currentTime + 0.03, nextTime);
        source.start(startAt);
        nextTime = startAt + audioBuffer.duration;
        if (!reportedStart) {
          reportedStart = true;
          playback.onStart();
        }
      }
      const remainingMs = Math.max(0, (nextTime - context.currentTime) * 1000);
      if (remainingMs > 0) await delay(remainingMs, playback.signal);
    } catch (cause) {
      if (playback.signal.aborted) return;
      stopSources();
      throw cause;
    } finally {
      playback.signal.removeEventListener("abort", onAbort);
      try {
        reader.releaseLock();
      } catch {
        // Already released.
      }
      for (const source of sources) activePcmSources.delete(source);
    }
  }

  /** Default inline audio playback for non-streaming TTS wires. */
  async function defaultPlayAudioBase64(
    base64: string,
    mimeType: string,
    playback: { signal: AbortSignal; onStart: () => void },
  ): Promise<void> {
    const audio = new Audio(`data:${mimeType};base64,${base64}`);
    activeAudioElements.add(audio);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          audio.onended = null;
          audio.onerror = null;
          playback.signal.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          cleanup();
          try {
            audio.pause();
          } catch {
            // Already stopped.
          }
          resolve();
        };
        audio.onended = () => {
          cleanup();
          resolve();
        };
        audio.onerror = () => {
          cleanup();
          reject(new Error("Inline interviewer audio could not be played."));
        };
        playback.signal.addEventListener("abort", onAbort, { once: true });
        void audio
          .play()
          .then(() => {
            if (playback.signal.aborted) return;
            playback.onStart();
          })
          .catch((cause: unknown) => {
            cleanup();
            reject(cause);
          });
      });
    } finally {
      activeAudioElements.delete(audio);
    }
  }

  async function streamedSpeech(sequenceNumber: number, signal: AbortSignal): Promise<void> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/tts/stream`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sequenceNumber }),
        signal,
      });
    } catch {
      if (signal.aborted) throw abortedError();
      throw networkError();
    }
    if (!response.ok) throw await httpFailure(response);
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!response.body || !contentType.startsWith("audio/l16")) {
      throw new ComposedTransportError(
        "speech_format",
        "The interviewer voice format is not supported.",
        false,
      );
    }
    let started = false;
    try {
      await (options.playPcm ?? defaultPlayPcm)(response.body, {
        signal,
        onStart: () => {
          if (started || signal.aborted) return;
          started = true;
          void queueSpeaking(true);
        },
      });
    } finally {
      if (started) await queueSpeaking(false);
    }
  }

  async function speak(
    utterance: ComposedUtterance,
    signal: AbortSignal,
  ): Promise<void> {
    if (disposed) throw disposedError();
    if (signal.aborted) throw abortedError();
    const speech = readSpeech(utterance.speech);
    if (!speech) {
      throw new ComposedTransportError(
        "speech_unavailable",
        "That interviewer line has no playable voice.",
        false,
      );
    }
    if (speech.kind === "silent") return;
    if (speech.kind === "inline") {
      let started = false;
      try {
        await (options.playAudioBase64 ?? defaultPlayAudioBase64)(
          speech.base64,
          speech.mimeType,
          {
            signal,
            onStart: () => {
              if (started || signal.aborted) return;
              started = true;
              void queueSpeaking(true);
            },
          },
        );
      } finally {
        if (started) await queueSpeaking(false);
      }
      return;
    }
    await streamedSpeech(speech.sequenceNumber, signal);
  }

  function commitCaption(
    handlers: ComposedCaptureHandlers,
    text: string,
    itemId: string,
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    handlers.onCaption({ text: trimmed, itemId, final: true });
  }

  async function startStreamCapture(
    handlers: ComposedCaptureHandlers,
    signal: AbortSignal,
    mediaStream: MediaStream,
  ): Promise<ComposedCaptureSession> {
    const eventSource = createEventSource(`${baseUrl}/asr/stream`);
    let cleanupReady = () => undefined;
    const readyPromise = new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (error: ComposedTransportError | null, streamId?: string) => {
        if (settled) return;
        settled = true;
        clearScheduled(timer);
        if (error) reject(error);
        else resolve(streamId ?? "");
      };
      const timer = schedule(() => {
        finish(
          new ComposedTransportError(
            "bridge_timeout",
            LIVE_BRIDGE_TIMEOUT_MESSAGE,
            true,
          ),
        );
      }, readyTimeoutMs);

      const onMessage = (event: Event) => {
        const parsed = parseLiveBridgeEvent(String((event as MessageEvent).data));
        if (!settled) {
          if (parsed.type === "ready") finish(null, parsed.streamId);
          else if (parsed.type === "error") {
            finish(
              new ComposedTransportError(
                "bridge_failed",
                safeMessage(parsed.message) ?? LIVE_BRIDGE_FAILED_MESSAGE,
                true,
              ),
            );
          }
          return;
        }
        handleBridgeEvent(parsed);
      };
      const onError = () => {
        if (settled) return;
        finish(
          new ComposedTransportError(
            "bridge_failed",
            LIVE_BRIDGE_CONNECT_FAILED_MESSAGE,
            true,
          ),
        );
      };
      const onAbort = () => {
        finish(abortedError());
      };
      eventSource.addEventListener("message", onMessage);
      eventSource.addEventListener("error", onError);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      cleanupReady = () => {
        eventSource.removeEventListener("error", onError);
        signal.removeEventListener("abort", onAbort);
      };
    });
    // The message listener stays attached for the lifetime of the bridge; only
    // the connect-time error/abort handlers are released after `ready`.
    let currentStreamId: string | null = null;
    let latestText = "";
    let pendingTranscript: string | null = null;
    let committedText = "";
    let stopped = false;
    let finalizing = false;
    let stopRelay: (() => void) | null = null;
    let uploader: BoundedPcmUploader | null = null;
    let shutdownPromise: Promise<void> | null = null;
    let resolveClosed: (() => void) | null = null;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const cancelClosedWait = () => resolveClosed?.();
    closedWaiters.add(cancelClosedWait);

    const handleBridgeEvent = (event: LiveBridgeEvent): void => {
      // Shutdown stops the relay but keeps reading the bridge: the provider's
      // final transcript can still arrive while DELETE drains, and finalize()
      // returns that text. Captions are closed from the first shutdown moment.
      if (stopped && !finalizing) return;
      if (event.type === "ready") {
        const transition = nextLiveBridgeStream(
          currentStreamId,
          currentStreamId !== null,
          event.streamId,
        );
        const release = liveBridgeStreamToRelease(transition);
        if (release) void deleteStream(release);
        currentStreamId = transition.streamId;
        if (activeBridge) activeBridge.streamId = transition.streamId;
        if (desiredSpeaking !== null) void queueSpeaking(desiredSpeaking);
        return;
      }
      if (event.type === "partial") {
        latestText = event.text;
        if (!finalizing) handlers.onCaption({ text: event.text, final: false });
        return;
      }
      if (event.type === "transcript") {
        latestText = event.text;
        pendingTranscript = event.text;
        return;
      }
      if (event.type === "final" && event.decisive && pendingTranscript) {
        const text = pendingTranscript;
        latestText = text;
        if (finalizing) {
          // Keep the text for finalize(); do not emit a second caption after
          // the adapter has already invalidated this capture generation.
          return;
        }
        pendingTranscript = null;
        committedText = text.trim();
        commitCaption(handlers, text, createItemId());
        return;
      }
      if (event.type === "error") {
        if (finalizing || stopped) return;
        handlers.onError(
          new ComposedTransportError(
            "bridge_failed",
            safeMessage(event.message) ?? LIVE_BRIDGE_FAILED_MESSAGE,
            true,
          ),
        );
        void shutdownCapture(true);
      }
    };

    let readyStreamId: string;
    try {
      readyStreamId = await readyPromise;
    } catch (cause) {
      cleanupReady();
      eventSource.close();
      stopTracks(mediaStream);
      throw cause;
    }
    cleanupReady();
    if (disposed) {
      eventSource.close();
      stopTracks(mediaStream);
      throw disposedError();
    }
    if (signal.aborted) {
      eventSource.close();
      stopTracks(mediaStream);
      throw abortedError();
    }
    if (!readyStreamId) {
      eventSource.close();
      stopTracks(mediaStream);
      throw networkError();
    }
    currentStreamId = readyStreamId;
    activeBridge = { streamId: readyStreamId, eventSource };

    uploader = createBoundedPcmUploader({
      upload: async (base64, uploadSignal) => {
        const streamId = currentStreamId;
        if (!streamId) return;
        const response = await fetchImpl(
          `${baseUrl}/asr/stream?streamId=${encodeURIComponent(streamId)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ streamId, audioBase64: base64 }),
            signal: uploadSignal,
          },
        );
        assertPcmUploadOk(response);
      },
      onFailure: (reason) => {
        if (stopped || finalizing) return;
        handlers.onError(
          new ComposedTransportError(
            "capture_failed",
            captureFailureMessage(reason),
            true,
          ),
        );
        void shutdownCapture(true);
      },
      merge: mergePcmBase64,
    });

    stopRelay = startRelay(
      mediaStream,
      (base64) => {
        if (stopped || !uploader) return;
        uploader.push(base64);
      },
      {
        // The adapter decides per window (interviewer speaking, mic off or a
        // stale capture). The transport adds only its own teardown gate.
        isActive: () => !stopped && handlers.isRelayActive(),
      },
    );

    if (desiredSpeaking !== null) void queueSpeaking(desiredSpeaking);

    async function shutdownCapture(discard: boolean): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      stopped = true;
      finalizing = true;
      shutdownPromise = (async () => {
        try {
          stopRelay?.();
        } catch {
          // Already stopped.
        }
        stopRelay = null;
        if (uploader) {
          const current = uploader;
          uploader = null;
          if (discard) {
            await current.stop({ discard: true });
          } else {
            const drained = await trackedTimeout(current.stop(), finalizeTimeoutMs);
            if (drained.timedOut) await current.stop({ discard: true });
          }
        }
        if (currentStreamId) {
          const id = currentStreamId;
          await deleteStream(id);
          if (closedPromise) {
            await trackedTimeout(closedPromise, finalizeTimeoutMs);
          }
        }
        eventSource.close();
        resolveClosed?.();
        activeBridge = null;
        stopTracks(mediaStream);
        closedWaiters.delete(cancelClosedWait);
      })();
      return shutdownPromise;
    }

    const closeHandler = () => {
      // A clean server close after finalize is expected; a close before ready is
      // handled by the connect promise. Resolve the bounded finalize wait.
      resolveClosed?.();
    };
    eventSource.addEventListener("error", closeHandler);

    let finalizePromise: Promise<{ text: string; itemId?: string } | null> | null = null;
    const session: ComposedCaptureSession = {
      finalize(): Promise<{ text: string; itemId?: string } | null> {
        // A trailing segment is returned exactly once; a later finalize waits
        // for the same teardown and then reports that nothing remains.
        if (finalizePromise) return finalizePromise.then(() => null);
        finalizePromise = (async () => {
          await shutdownCapture(false);
          const candidate = (pendingTranscript ?? latestText).trim();
          pendingTranscript = null;
          if (!candidate || candidate === committedText) return null;
          committedText = candidate;
          return { text: candidate };
        })();
        return finalizePromise;
      },
      async stop(): Promise<void> {
        await shutdownCapture(true);
      },
    };
    return session;
  }

  async function startBatchCapture(
    handlers: ComposedCaptureHandlers,
    signal: AbortSignal,
    mediaStream: MediaStream,
  ): Promise<ComposedCaptureSession> {
    type BatchLine = { text: string; itemId: string };

    let stopped = false;
    let shutdownPromise: Promise<BatchLine | null> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let recorder: MediaRecorder | null = null;
    let pending: Blob[] = [];
    let settleFinalWindow: ((blob: Blob | null) => void) | null = null;
    // Startup owns a separate abort signal. Uploads must outlive the successful
    // startup; they are cancelled only when this capture is discarded.
    const uploadController = new AbortController();
    const deliverer = createOrderedWindowDeliverer<BatchLine | null>((line) => {
      if (line) commitCaption(handlers, line.text, line.itemId);
    });
    const inflight = new Set<Promise<unknown>>();

    const submitWindow = (
      blob: Blob,
      mimeType: string,
      deliver: boolean,
    ): Promise<BatchLine | null> => {
      const sequence = deliver ? deliverer.issue() : null;
      let line: BatchLine | null = null;
      const run = (async () => {
        try {
          const audioBase64 = await blobToBase64(blob);
          if (audioBase64.length === 0) return null;
          const response = await fetchImpl(`${baseUrl}/transcribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audioBase64, mimeType }),
            signal: uploadController.signal,
          });
          if (!response.ok) {
            if (!stopped) {
              handlers.onError(await httpFailure(response));
            }
            return null;
          }
          const body = (await response.json()) as { text?: unknown };
          const text = typeof body.text === "string" ? body.text.trim() : "";
          line = text ? { text, itemId: createItemId() } : null;
          return line;
        } catch (cause) {
          if (!stopped && !uploadController.signal.aborted) {
            handlers.onError(
              cause instanceof ComposedTransportError ? cause : networkError(),
            );
          }
          return null;
        } finally {
          if (sequence !== null) deliverer.settle(sequence, line);
        }
      })().finally(() => {
        inflight.delete(run);
      });
      inflight.add(run);
      return run;
    };

    const startRecorder = (): void => {
      if (stopped) return;
      const next = new MediaRecorder(mediaStream);
      recorder = next;
      pending = [];
      next.ondataavailable = (event) => {
        if (event.data.size > 0) pending.push(event.data);
      };
      next.onstop = () => {
        if (timer) {
          clearScheduled(timer);
          timer = null;
        }
        if (recorder === next) recorder = null;
        const chunks = pending;
        pending = [];
        const settleFinal = settleFinalWindow;
        settleFinalWindow = null;
        if (settleFinal) {
          // The trailing window is returned from finalize() instead of being
          // emitted as a caption: muting has already invalidated the adapter's
          // caption callbacks for this capture generation.
          settleFinal(
            chunks.length > 0
              ? new Blob(chunks, {
                  type: recorderWindowMime(next.mimeType, chunks[0]?.type),
                })
              : null,
          );
          return;
        }
        if (chunks.length > 0 && !stopped) {
          const mimeType = recorderWindowMime(next.mimeType, chunks[0]?.type);
          void submitWindow(new Blob(chunks, { type: mimeType }), mimeType, true);
        }
        if (!stopped) startRecorder();
      };
      next.start();
      timer = schedule(() => {
        timer = null;
        try {
          next.stop();
        } catch {
          // Already stopped by teardown.
        }
      }, BATCH_WINDOW_MS);
    };

    if (disposed || signal.aborted) {
      stopTracks(mediaStream);
      throw disposed ? disposedError() : abortedError();
    }
    startRecorder();

    async function shutdownBatch(discard: boolean): Promise<BatchLine | null> {
      if (shutdownPromise) return shutdownPromise;
      stopped = true;
      shutdownPromise = (async () => {
        try {
          if (timer) {
            clearScheduled(timer);
            timer = null;
          }
          const current = recorder;
          recorder = null;
          if (current) {
            if (discard) {
              // Discarding never needs the trailing audio; release the
              // recorder and let its stop event settle without blocking.
              try {
                current.stop();
              } catch {
                // Already stopped.
              }
              uploadController.abort();
              await Promise.allSettled([...inflight]);
              return null;
            }
            // Wait for the recorder's own final `dataavailable`/`stop` pair so
            // the audio recorded since the last 5 s window is not dropped.
            const window = new Promise<Blob | null>((resolve) => {
              settleFinalWindow = resolve;
              try {
                current.stop();
              } catch {
                settleFinalWindow = null;
                resolve(null);
              }
            });
            const outcome = await trackedTimeout(window, finalizeTimeoutMs);
            if (outcome.timedOut) settleFinalWindow = null;
            const finalBlob = outcome.timedOut ? null : (outcome.value ?? null);
            // Earlier windows deliver their captions in capture order before
            // the trailing audio becomes this finalize result.
            await Promise.allSettled([...inflight]);
            if (!finalBlob || finalBlob.size === 0) return null;
            const mimeType = recorderWindowMime(finalBlob.type, undefined);
            return await submitWindow(finalBlob, mimeType, false);
          }
          if (discard) uploadController.abort();
          await Promise.allSettled([...inflight]);
          return null;
        } finally {
          // Release the microphone even if the final upload failed or the
          // wait timed out.
          uploadController.abort();
          stopTracks(mediaStream);
        }
      })();
      return shutdownPromise;
    }

    return {
      async finalize() {
        // Batch windows are complete recordings, but the last, partial window
        // is only flushed when the recorder stops. Return its transcript here:
        // the adapter invalidates caption callbacks before finalizing.
        return shutdownBatch(false);
      },
      async stop() {
        await shutdownBatch(true);
      },
    };
  }

  async function resolveAsrMode(signal: AbortSignal): Promise<"stream" | "batch"> {
    const body = await requestJson<{ mode?: unknown }>("/asr/config", { method: "GET" }, signal);
    if (body.mode === "stream") return "stream";
    if (body.mode === "batch") return "batch";
    throw new ComposedTransportError(
      "asr_config",
      "The speech-recognition mode is not configured.",
      false,
    );
  }

  const transport: ComposedTransport = {
    async open(
      _input,
      openOptions,
    ): Promise<ComposedOpening> {
      const body = await requestJson<TurnBody>(
        "/opening",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
        openOptions.signal,
      );
      if (deferredOf(body) === null) {
        // An explicit null means the opening was already consumed (a reload).
        // Restore the persisted transcript instead of failing as an empty
        // conversation; a failed fetch must surface rather than fabricate one.
        const persisted = await requestJson<TurnBody>(
          "/turns",
          { method: "GET" },
          openOptions.signal,
        );
        return { utterances: [], history: historyOf(persisted) };
      }
      return { utterances: openingUtterances(body) };
    },

    async submitTurn(
      input: ComposedTurnInput,
      turnOptions,
    ): Promise<ComposedReply> {
      const body = await requestJson<TurnBody>(
        "/turns",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contentText: input.text,
            idempotencyKey: input.idempotencyKey,
            ...(input.expectedUnitId !== undefined
              ? { expectedUnitId: input.expectedUnitId }
              : {}),
          }),
        },
        turnOptions.signal,
      );
      return {
        utterances: replyUtterances(body),
        endCall: body.endCall === true,
      };
    },

    speak(utterance, speakOptions): Promise<void> {
      return speak(utterance, speakOptions.signal);
    },

    async startCapture(
      handlers,
      captureOptions,
    ): Promise<ComposedCaptureSession> {
      if (disposed) throw disposedError();
      if (captureOptions.signal.aborted) throw abortedError();
      const controller = newController(captureOptions.signal);
      let mediaStream: MediaStream | null = null;
      try {
        mediaStream = await getUserMedia({ audio: true });
        if (disposed || controller.signal.aborted) {
          stopTracks(mediaStream);
          throw disposed ? disposedError() : abortedError();
        }
        const mode = await resolveAsrMode(controller.signal);
        if (disposed || controller.signal.aborted) {
          stopTracks(mediaStream);
          throw disposed ? disposedError() : abortedError();
        }
        const session =
          mode === "stream"
            ? await startStreamCapture(handlers, controller.signal, mediaStream)
            : await startBatchCapture(handlers, controller.signal, mediaStream);
        if (disposed) {
          await session.stop();
          throw disposedError();
        }
        activeCapture = session;
        return {
          finalize: async (finalizeOptions) => {
            if (finalizeOptions.signal.aborted) return null;
            return session.finalize({ signal: finalizeOptions.signal });
          },
          stop: async () => {
            if (activeCapture === session) activeCapture = null;
            await session.stop();
          },
        };
      } catch (cause) {
        stopTracks(mediaStream);
        if (disposed) throw disposedError();
        if (cause instanceof ComposedTransportError) throw cause;
        if (captureOptions.signal.aborted) throw abortedError();
        throw new ComposedTransportError(
          "capture_failed",
          "The microphone or live transcription could not be started. You can type your answer instead.",
          true,
        );
      } finally {
        releaseController(controller);
      }
    },

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        for (const controller of controllers) controller.abort();
        controllers.clear();
        // Settle a finalize that is waiting for the bridge's SSE close. Clearing
        // its timeout alone would leave the wait (and this disposal) pending.
        for (const settle of closedWaiters) settle();
        closedWaiters.clear();
        const bridge = activeBridge;
        activeBridge = null;
        if (bridge) {
          try {
            bridge.eventSource.close();
          } catch {
            // Already closed.
          }
        }
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        const capture = activeCapture;
        activeCapture = null;
        if (capture) {
          try {
            await capture.stop();
          } catch {
            // Idempotent teardown: a second caller still resolves.
          }
        }
        for (const audio of activeAudioElements) {
          try {
            audio.pause();
          } catch {
            // Already stopped.
          }
        }
        activeAudioElements.clear();
        for (const source of activePcmSources) {
          try {
            source.stop();
          } catch {
            // Already ended.
          }
        }
        activePcmSources.clear();
        const context = audioContext;
        audioContext = null;
        if (context) await context.close().catch(() => undefined);
      })();
      return disposePromise;
    },
  };

  return transport;
}
