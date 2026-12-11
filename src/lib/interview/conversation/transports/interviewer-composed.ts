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
  /**
   * Microphone chosen in the waiting room. Applied to capture so the room does
   * not silently switch to the browser default.
   */
  micDeviceId?: string | null;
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
  /**
   * Exposes the interviewer's TTS playback as a stream so the candidate's
   * review recording can include it. Called once when the playback graph is
   * created, and again with null when the transport is disposed.
   */
  onPlaybackStream?: (stream: MediaStream | null) => void;
  /**
   * Exposes the current microphone capture stream (null when capture stops),
   * so the review recording can mix the candidate's own voice.
   */
  onCaptureStream?: (stream: MediaStream | null) => void;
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
  /**
   * Deadline for one batch `/transcribe` request, including its response
   * body. A provider that stops answering must not leave mute unresolved.
   */
  transcribeTimeoutMs?: number;
}

const DEFAULT_READY_TIMEOUT_MS = 12_000;
const DEFAULT_FINALIZE_TIMEOUT_MS = 5_000;
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 20_000;
const SPEAKING_REPORT_TIMEOUT_MS = 1_500;
const BATCH_WINDOW_MS = 5_000;
/**
 * How often a live batch capture reads the gate without a flush to learn from.
 * Flushes are the primary reading; this timer only catches the reading taken
 * right after capture starts and a reopening that lands between flushes.
 */
const BATCH_GATE_SAMPLE_MS = 250;
/**
 * How often a running batch recorder flushes the audio it already holds.
 * Every flush is also a gate reading, so a transition is noticed within one
 * flush. Keeping it short also bounds how much audio around a close can end up
 * in the last recording: without a timeslice the browser delivers everything in
 * one final chunk after `stop()`, when the gate can no longer be observed.
 */
const BATCH_CHUNK_TIMESLICE_MS = 100;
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

function transcriptionTimeoutError(): ComposedTransportError {
  return new ComposedTransportError(
    "timeout",
    "The last words took too long to transcribe. Try again.",
    true,
  );
}

function httpError(
  status: number,
  serverMessage: string | null,
  serverCode: string | null = null,
): ComposedTransportError {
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
    // Only the body code proves an answer is stale. A bare 409 or
    // `invalid_state` may be recoverable and keeps the ordinary mapping: the
    // surface must never infer staleness from the status alone.
    if (serverCode === "stale_answer") {
      return new ComposedTransportError(
        "stale_answer",
        serverMessage ??
          "That answer no longer belongs to the current question and was not saved.",
        false,
      );
    }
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
 *
 * Interviewer rows also carry the assessment unit of the question on screen
 * (`unitId`), so the adapter can pin the first answer after a reload instead of
 * omitting `expectedUnitId` and letting the server attach it to whatever unit
 * is current when the answer arrives.
 */
type InterviewerHistoryTurn = ComposedHistoryTurn & { unitId?: string };

function historyOf(body: TurnBody): InterviewerHistoryTurn[] {
  return messagesOf(body)
    .filter(
      (message) =>
        message.speakerType === "candidate" || message.speakerType === "interviewer",
    )
    .sort((left, right) => left.sequenceNumber - right.sequenceNumber)
    .map((message) => {
      const interviewer = message.speakerType === "interviewer";
      return {
        speaker: interviewer ? "interviewer" : "candidate",
        text: message.contentText,
        ...(message.captionItemId ? { itemId: message.captionItemId } : {}),
        ...(interviewer && message.assessmentUnitId
          ? { unitId: message.assessmentUnitId }
          : {}),
      };
    });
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
  const micDeviceId = options.micDeviceId;
  const startRelay = options.startRelay ?? startPcmRelay;
  const createItemId = options.createItemId ?? (() => globalThis.crypto.randomUUID());
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const finalizeTimeoutMs = options.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS;
  const transcribeTimeoutMs =
    options.transcribeTimeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS;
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
  let playbackTap: MediaStreamAudioDestinationNode | null = null;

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

  /**
   * Read one error body once: the stable code and the safe message come from
   * the same parse because a `Response` body can only be consumed once. The
   * code is returned verbatim (never inferred from the status) so the turn
   * path can recognise `stale_answer` and release the answer it will never
   * store, while every other failure keeps its existing mapping.
   */
  async function readServerError(
    response: Response,
  ): Promise<{ code: string | null; message: string | null }> {
    try {
      const raw = await response.text();
      if (!raw) return { code: null, message: null };
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const error = parsed.error;
      const row =
        error && typeof error === "object" ? (error as Record<string, unknown>) : null;
      const code = typeof row?.code === "string" ? row.code : null;
      return {
        code,
        message: safeMessage(parsed.message) ?? safeMessage(row?.message),
      };
    } catch {
      return { code: null, message: null };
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
    if (!response.ok) {
      const failure = await readServerError(response);
      throw httpError(response.status, failure.message, failure.code);
    }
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
    const failure = await readServerError(response);
    return httpError(response.status, failure.message, failure.code);
  }

  function ensureAudioContext(): AudioContext | null {
    if (typeof AudioContext === "undefined") return null;
    if (!audioContext) audioContext = new AudioContext();
    if (audioContext && !playbackTap) {
      playbackTap = audioContext.createMediaStreamDestination();
      options.onPlaybackStream?.(playbackTap.stream);
    }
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
        if (playbackTap) source.connect(playbackTap);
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

  async function streamedSpeech(
    sequenceNumber: number,
    signal: AbortSignal,
    onStart?: () => void,
  ): Promise<void> {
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
          onStart?.();
        },
      });
    } finally {
      if (started) await queueSpeaking(false);
    }
  }

  async function speak(
    utterance: ComposedUtterance,
    { signal, onStart }: { signal: AbortSignal; onStart?: () => void },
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
              onStart?.();
            },
          },
        );
      } finally {
        if (started) await queueSpeaking(false);
      }
      return;
    }
    await streamedSpeech(speech.sequenceNumber, signal, onStart);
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
    /** A deliberate discard owns the shutdown; a late failure loses no answer. */
    let discarding = false;
    /** First refused PCM window lost while the graceful mute drain was running. */
    let drainFailure: PcmUploadFailure | null = null;
    /**
     * The graceful drain ran out of time and the rest of the answer is gone.
     * Per the owner decision that is never a reason to refuse the take: the
     * text already captured is submitted and the server judges continuity.
     */
    let drainLost = false;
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

    // The bridge's own close (including the one DELETE triggers) settles the
    // bounded finalize wait. Register it before relay startup so a startup
    // failure runs the same shutdown without waiting out the whole deadline.
    const closeHandler = () => {
      // A clean server close after finalize is expected; a close before ready is
      // handled by the connect promise. Resolve the bounded finalize wait.
      resolveClosed?.();
    };
    eventSource.addEventListener("error", closeHandler);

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
        if (stopped || finalizing) {
          // A window lost while the graceful mute drain runs cannot be retried:
          // its audio is already gone. A refusal is remembered so finalize()
          // can report it; a timeout only marks the drain as lost, because the
          // owner decision is to submit the captured text rather than refuse an
          // answer for audio that might be incomplete. A deliberate discard is
          // not a loss.
          if (finalizing && !discarding) {
            if (reason === "timeout") drainLost = true;
            else drainFailure ??= reason;
          }
          return;
        }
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

    try {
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
    } catch (cause) {
      // Relay startup failed after the bridge connected. Release the provider
      // stream through the ordinary shutdown before propagating: the caller's
      // catch only stops local media, so leaving the EventSource open would
      // leak the connection (and could hit per-interview stream limits) the
      // next time the microphone is opened.
      await shutdownCapture(true);
      throw cause;
    }

    if (desiredSpeaking !== null) void queueSpeaking(desiredSpeaking);

    async function shutdownCapture(discard: boolean): Promise<void> {
      if (shutdownPromise) return shutdownPromise;
      if (discard) discarding = true;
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
            if (drained.timedOut) {
              // The upload did not settle before the deadline. The audio it
              // carried is gone, so mark the drain lost: finalize() submits the
              // text captured so far instead of refusing the take.
              drainLost = true;
              await current.stop({ discard: true });
            }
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

    let finalizePromise: Promise<{ text: string; itemId?: string } | null> | null = null;
    const session: ComposedCaptureSession = {
      finalize(): Promise<{ text: string; itemId?: string } | null> {
        // A trailing segment is returned exactly once; a later finalize waits
        // for the same teardown and then reports that nothing remains.
        if (finalizePromise) {
          // A failed finalize already released the capture. Resolving null on
          // the retry lets the adapter drop the dead session instead of asking
          // again for audio that no longer exists.
          return finalizePromise.then(
            () => null,
            () => null,
          );
        }
        finalizePromise = (async () => {
          await shutdownCapture(false);
          // A refused upload during the drain is retryable: the provider
          // actively rejected audio, so the adapter offers a fresh capture. A
          // lost drain (timeout) is different: the owner decision says never
          // refuse because audio might be incomplete. Submit what was
          // transcribed and let the server judge continuity.
          if (drainFailure && !drainLost) {
            throw new ComposedTransportError(
              "capture_failed",
              captureFailureMessage(drainFailure),
              true,
            );
          }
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

  /**
   * Batch-recognition capture. Audio is gated before it is encoded: a recorder
   * exists only for a gate episode that was observed open, and every upload is
   * one recorder's own complete stream. A probe recorder runs while the gate is
   * closed so reopening is noticed; its audio is never collected.
   *
   * Ownership rules:
   * - An uploaded recording contains only audio captured after a gate reading
   *   said the candidate has the floor. Playback captured while the gate was
   *   closed is never part of an upload, and two recordings are never glued
   *   together: each upload starts with the header of the recorder that made it.
   * - Mute closes the gate episode; it never opens one, so a window whose gate
   *   only turned active at mute is discarded.
   * - Text from an earlier window that settles after mute is not delivered as
   *   a caption, because the adapter has invalidated that generation. It is
   *   kept in capture order and returned with the trailing transcript.
   * - The microphone is released as soon as the recorder flush is over, before
   *   any `/transcribe` upload is awaited, and every upload has a deadline.
   * - A provider failure is thrown as a retryable error and the trailing
   *   recording is retained, so a later finalize re-uploads it instead of
   *   reporting silence.
   * - Only the first finalize attempt that succeeds may take the transcript; a
   *   later call resolves null so one answer cannot be posted twice.
   */
  async function startBatchCapture(
    handlers: ComposedCaptureHandlers,
    signal: AbortSignal,
    mediaStream: MediaStream,
  ): Promise<ComposedCaptureSession> {
    type BatchLine = { text: string; itemId: string };
    type BatchWindow = { blob: Blob; mimeType: string };
    /**
     * One recorder and the audio it produced. `allowed` is null only for the
     * recorder opened before the first gate reading: it becomes true if that
     * reading says "open" before the recorder flushed any audio. `collecting`
     * goes false when a close reading ends the episode, so nothing the
     * microphone hears after the interviewer starts is ever appended.
     */
    type BatchSegment = {
      recorder: MediaRecorder;
      chunks: Blob[];
      allowed: boolean | null;
      collecting: boolean;
      finalizer: ((blob: Blob | null) => void) | null;
      /**
       * This recorder's own rotation timer. Only this recorder's stop path
       * clears it, so a late stop callback can never cancel the rotation of
       * the recorder that replaced it.
       */
      rotateTimer: ReturnType<typeof setTimeout> | null;
      /** True once this recorder's final blob has been delivered or dropped. */
      finished: boolean;
    };

    let stopped = false;
    let discarded = false;
    /** Resolves with the recorder's trailing window; one flush per capture. */
    let released: Promise<BatchWindow | null> | null = null;
    let firstFinalize: Promise<BatchLine | null> | null = null;
    let retryFinalize: Promise<BatchLine | null> | null = null;
    /** True once a finalize attempt succeeded, with text or with silence. */
    let finalized = false;
    /** The trailing recording kept for a retried finalize after a failure. */
    let retainedTail: BatchWindow | null = null;
    /** Earlier window text that arrived after mute, in capture order. */
    const retainedLines: BatchLine[] = [];
    /**
     * Windows whose transcription failed, in capture order. Their deliverer
     * slots stay unsettled so later text cannot overtake them, and finalize
     * retries them instead of saving a truncated answer.
     */
    const pendingWindows: { sequence: number; blob: Blob }[] = [];

    let gateTimer: ReturnType<typeof setTimeout> | null = null;
    /** The one recorder that currently owns the microphone. */
    let segment: BatchSegment | null = null;
    /**
     * Recorders whose `stop()` has been called but whose final blob has not
     * been delivered yet. They stay reachable so mute landing in that gap
     * cannot lose the closing segment. With the ownership guard in
     * `beginRecorder` there is at most one live or closing recorder at a time.
     */
    const closing = new Set<BatchSegment>();

    // Uploads must outlive the successful startup signal, which the adapter
    // aborts as soon as startCapture resolves. They are cancelled only when
    // this capture is discarded.
    const uploadController = new AbortController();
    const inflight = new Set<Promise<unknown>>();
    const deliverer = createOrderedWindowDeliverer<BatchLine | null>((line) => {
      if (!line) return;
      if (stopped) {
        // A caption from this generation would be dropped by the adapter, so
        // keep the words for the finalized tail instead.
        retainedLines.push(line);
        return;
      }
      commitCaption(handlers, line.text, line.itemId);
    });

    function parseTranscribeFailure(raw: string): {
      code: string | null;
      message: string | null;
    } {
      if (!raw) return { code: null, message: null };
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const error = parsed.error;
        let code: string | null = null;
        let message = safeMessage(parsed.message);
        if (error && typeof error === "object") {
          const row = error as Record<string, unknown>;
          if (typeof row.code === "string") code = row.code;
          message = message ?? safeMessage(row.message);
        }
        return { code, message };
      } catch {
        return { code: null, message: null };
      }
    }

    async function responseText(response: Response): Promise<string> {
      try {
        return await response.text();
      } catch {
        return "";
      }
    }

    /** Reject with the timeout error even when `fetch` ignores its signal. */
    function withDeadline<T>(
      task: Promise<T>,
      ms: number,
      onTimeout: () => void,
    ): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const deadline = schedule(() => {
          if (settled) return;
          settled = true;
          onTimeout();
          reject(transcriptionTimeoutError());
        }, ms);
        task.then(
          (value) => {
            if (settled) return;
            settled = true;
            clearScheduled(deadline);
            resolve(value);
          },
          (cause) => {
            if (settled) return;
            settled = true;
            clearScheduled(deadline);
            reject(cause);
          },
        );
      });
    }

    /**
     * Transcribe one recording. A 200 with empty text and 422/`no_speech` are
     * silence; every other refusal, a timeout and a network failure are thrown
     * so the caller can surface them instead of mistaking them for silence.
     */
    async function transcribeWindow(blob: Blob): Promise<BatchLine | null> {
      const mimeType = recorderWindowMime(blob.type, undefined);
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (uploadController.signal.aborted) controller.abort();
      else uploadController.signal.addEventListener("abort", abort, { once: true });
      let timedOut = false;
      const request = (async (): Promise<BatchLine | null> => {
        const audioBase64 = await blobToBase64(blob);
        if (audioBase64.length === 0) return null;
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/transcribe`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ audioBase64, mimeType }),
            signal: controller.signal,
          });
        } catch {
          if (timedOut) throw transcriptionTimeoutError();
          if (uploadController.signal.aborted || controller.signal.aborted) {
            throw abortedError();
          }
          throw networkError();
        }
        if (!response.ok) {
          const failure = parseTranscribeFailure(await responseText(response));
          // The route reports an empty recording as 422/no_speech. That is an
          // empty answer, not a provider failure.
          if (response.status === 422 && failure.code === "no_speech") {
            return null;
          }
          throw httpError(response.status, failure.message);
        }
        let body: { text?: unknown };
        try {
          body = (await response.json()) as { text?: unknown };
        } catch {
          throw new ComposedTransportError(
            "bad_response",
            "The interviewer service returned an unreadable reply.",
            true,
          );
        }
        const text = typeof body.text === "string" ? body.text.trim() : "";
        return text ? { text, itemId: createItemId() } : null;
      })();
      try {
        return await withDeadline(request, transcribeTimeoutMs, () => {
          timedOut = true;
          controller.abort();
        });
      } finally {
        uploadController.signal.removeEventListener("abort", abort);
      }
    }

    const submitWindow = (blob: Blob): Promise<BatchLine | null> => {
      const sequence = deliverer.issue();
      const run = (async (): Promise<BatchLine | null> => {
        try {
          const line = await transcribeWindow(blob);
          // Only a delivered caption or an explicit silence settles the slot.
          // A failure keeps it open so later windows cannot overtake it.
          deliverer.settle(sequence, line);
          return line;
        } catch (cause) {
          if (discarded || uploadController.signal.aborted) {
            // A cancelled answer cannot be retried; let the order advance.
            deliverer.settle(sequence, null);
            return null;
          }
          // Keep the recording so finalize can retry it. A window that already
          // produced a caption never reaches this branch, so it is never
          // uploaded twice.
          pendingWindows.push({ sequence, blob });
          // While capture is live the failure is visible to the adapter. After
          // mute this generation's listener is gone, so the retry surfaces
          // through finalize instead.
          if (!stopped) {
            handlers.onError(
              cause instanceof ComposedTransportError ? cause : networkError(),
            );
          }
          return null;
        }
      })().finally(() => {
        inflight.delete(run);
      });
      inflight.add(run);
      return run;
    };

    /**
     * The recording assembled from one segment, or null when it holds no
     * candidate audio. Chunks are only ever taken from a single recorder, so
     * the blob is one self-describing recording rather than the concatenation
     * of two streams (which a decoder could not read).
     */
    function assembleSegment(target: BatchSegment): Blob | null {
      if (target.allowed !== true || target.chunks.length === 0) return null;
      return new Blob(target.chunks, {
        type: recorderWindowMime(target.recorder.mimeType, target.chunks[0]?.type),
      });
    }

    /** Clear the rotation timer this recorder owns, and nothing else. */
    function clearRotation(target: BatchSegment): void {
      if (!target.rotateTimer) return;
      clearScheduled(target.rotateTimer);
      target.rotateTimer = null;
    }

    /**
     * Stop one recorder. Its `stop` handler assembles and delivers the audio:
     * an allowed segment is uploaded, a probe is thrown away. The recorder
     * stays reachable through `closing` until that handler runs, so a finalize
     * in the gap still receives its final flush.
     */
    function stopRecorder(target: BatchSegment): void {
      clearRotation(target);
      if (closing.has(target)) return;
      if (segment === target) segment = null;
      if (target.recorder.state === "inactive") {
        // No stop event will come for an already-inactive recorder.
        target.collecting = false;
        finishSegment(target);
        return;
      }
      closing.add(target);
      try {
        target.recorder.stop();
      } catch {
        // Already stopped by a concurrent teardown; no `stop` event will come.
        closing.delete(target);
        target.collecting = false;
        finishSegment(target);
      }
    }

    /**
     * Deliver one recorder's final blob exactly once. A claimed finalizer takes
     * it; otherwise a trusted recording is uploaded and a probe is dropped.
     * After that, only a recorder that finishes while no other recorder is live
     * or closing may start its replacement.
     */
    function finishSegment(target: BatchSegment): void {
      clearRotation(target);
      closing.delete(target);
      if (segment === target) segment = null;
      if (target.finished) return;
      target.finished = true;
      const blob = assembleSegment(target);
      const finalizer = target.finalizer;
      target.finalizer = null;
      if (finalizer) {
        // The trailing recording is returned from finalize() instead of being
        // emitted as a caption: muting has already invalidated the adapter's
        // caption callbacks for this capture generation.
        finalizer(blob);
        return;
      }
      if (blob && !discarded) void submitWindow(blob);
      if (stopped) return;
      // Ownership: a replacement may start only when no other recorder owns
      // the capture. `beginRecorder` re-checks this.
      if (segment || closing.size > 0) return;
      // A rotation leaves the gate open and starts the next episode; a close
      // starts a probe. Re-reading is cheaper than tracking why we stopped.
      beginRecorder(handlers.isRelayActive(), true);
    }

    /**
     * Rotate a long episode so every upload stays a bounded, complete file.
     * The timer belongs to `target`: only target's own stop path clears it.
     */
    function scheduleRotation(target: BatchSegment): void {
      if (stopped || target.rotateTimer) return;
      target.rotateTimer = schedule(() => {
        target.rotateTimer = null;
        if (stopped || segment !== target) return;
        // `collecting` stays true: the flush that `stop()` delivers holds the
        // candidate's audio since the previous flush and belongs to this file.
        stopRecorder(target);
      }, BATCH_WINDOW_MS);
    }

    /**
     * Start a recorder. A gate that is open produces an allowed segment; a
     * closed one produces a probe whose audio is only used to notice reopening.
     * The recorder opened at capture start passes null because the adapter
     * publishes the capture generation after `startCapture` resolves, so the
     * earliest honest reading is the sample scheduled at 0 ms.
     *
     * Ownership: never displaces a live recorder or starts while another one is
     * still delivering its stop, so two recorders cannot own the same speech.
     * The segment is stored only after construction and `start()` succeed; a
     * failure releases the capture and is reported unless the caller is
     * startup, which turns it into a rejected `startCapture` instead.
     */
    function beginRecorder(allowed: boolean | null, reportFailure: boolean): boolean {
      // The startup signal is aborted as soon as startCapture resolves, so it
      // cannot gate recorders that outlive startup; `stopped`/`disposed` do.
      if (stopped || disposed) return false;
      if (segment || closing.size > 0) return false;
      let next: BatchSegment | null = null;
      try {
        const recorder = new MediaRecorder(mediaStream);
        const candidate: BatchSegment = {
          recorder,
          chunks: [],
          allowed,
          collecting: true,
          finalizer: null,
          rotateTimer: null,
          finished: false,
        };
        next = candidate;
        recorder.ondataavailable = (event) => {
          const data = event.data;
          if (!data || data.size === 0 || !candidate.collecting) return;
          if (stopped) {
            // Finalize owns the tail, and only an already-trusted recording may
            // keep it: the audio since the last flush is the candidate's last
            // words at mute.
            if (candidate.allowed === true) candidate.chunks.push(data);
            return;
          }
          const active = handlers.isRelayActive();
          if (candidate.allowed === true) {
            // The flush covers the interval that ends now, and every earlier
            // reading of that interval said the candidate had the floor. It is
            // kept, then a close ends the episode so nothing recorded during
            // playback is added after it.
            candidate.chunks.push(data);
            if (!active) {
              candidate.collecting = false;
              stopRecorder(candidate);
            }
            return;
          }
          if (!active) {
            // The first reading says playback, so the recorder opened at capture
            // start is a probe: hearing the gate open must restart it instead of
            // promoting audio it already recorded.
            if (candidate.allowed === null) candidate.allowed = false;
            return;
          }
          if (candidate.allowed === null && candidate.chunks.length === 0) {
            // The probe opened at capture start heard the gate open before it
            // flushed anything: promoting it is byte-identical to starting a
            // fresh recorder now, and it keeps speech muted before the first
            // periodic sample.
            candidate.allowed = true;
            candidate.chunks.push(data);
            return;
          }
          // A probe heard the gate open: its audio is playback. Throw it away and
          // start a recording that begins with candidate audio.
          candidate.collecting = false;
          stopRecorder(candidate);
        };
        recorder.onstop = () => {
          finishSegment(candidate);
        };
        recorder.start(BATCH_CHUNK_TIMESLICE_MS);
      } catch {
        // Construction or `start` failed, so no recorder owns the microphone.
        // Drop the half-built segment so a late stop event cannot deliver a
        // fragment, then release the capture: a replacement reports through
        // `onError`, while startup rejects `startCapture` instead.
        if (next) {
          clearRotation(next);
          next.collecting = false;
          next.finished = true;
          next.finalizer = null;
          try {
            next.recorder.stop();
          } catch {
            // Already inactive; nothing was recording.
          }
        }
        failCapture(reportFailure);
        return false;
      }
      if (!next) return false;
      segment = next;
      // Every live recorder has its own rotation timer, probes included, so a
      // recording can never be left unrotated.
      scheduleRotation(next);
      return true;
    }

    /**
     * Read the gate without a flush. The recorder flushes are the primary
     * reading; this catches the 0 ms reading after capture starts and a
     * transition that lands between flushes.
     */
    function observeGate(): void {
      if (stopped) return;
      const active = handlers.isRelayActive();
      const current = segment;
      if (!current) {
        beginRecorder(active, true);
        return;
      }
      if (active) {
        if (current.allowed === true) return;
        if (current.allowed === null && current.chunks.length === 0) {
          // The startup recorder's own rotation timer already covers it.
          current.allowed = true;
          return;
        }
        // A probe heard the gate open: discard its playback and start over.
        current.collecting = false;
        stopRecorder(current);
        return;
      }
      if (current.allowed === null) {
        // First reading is "playback": the startup recorder is a probe, so a
        // later open restarts it rather than promoting audio it already heard.
        current.allowed = false;
        return;
      }
      if (current.allowed === true) {
        // Close observed between flushes. The flush `stop()` delivers is
        // dropped, because it can only hold audio from after the interviewer
        // started.
        current.collecting = false;
        stopRecorder(current);
      }
    }

    /**
     * A recorder that cannot be started or replaced is a terminal capture
     * failure: no recorder owns the microphone any more. Release everything and
     * tell the adapter, so its retry opens a genuinely new capture instead of
     * speaking into silence. Startup passes `report = false` because its
     * failure is thrown from `startCapture`, where the adapter is listening.
     */
    function failCapture(report: boolean): void {
      if (stopped) return;
      stopped = true;
      stopGateSample();
      const abandon = (target: BatchSegment) => {
        clearRotation(target);
        target.collecting = false;
        target.finished = true;
        target.finalizer = null;
        try {
          target.recorder.stop();
        } catch {
          // Already inactive; nothing was recording.
        }
      };
      if (segment) {
        abandon(segment);
        segment = null;
      }
      for (const target of closing) abandon(target);
      closing.clear();
      stopTracks(mediaStream);
      if (report) {
        handlers.onError(
          new ComposedTransportError(
            "capture_failed",
            "The microphone stopped recording. Turn it on again to continue.",
            true,
          ),
        );
      }
    }

    function scheduleGateSample(delayMs = BATCH_GATE_SAMPLE_MS): void {
      if (stopped || gateTimer) return;
      gateTimer = schedule(() => {
        gateTimer = null;
        if (stopped) return;
        observeGate();
        scheduleGateSample();
      }, delayMs);
    }

    function stopGateSample(): void {
      if (!gateTimer) return;
      clearScheduled(gateTimer);
      gateTimer = null;
    }

    if (disposed || signal.aborted) {
      stopTracks(mediaStream);
      throw disposed ? disposedError() : abortedError();
    }
    if (!beginRecorder(null, false)) {
      // The first recorder never started. Fail startCapture instead of
      // returning a session that cannot record; the adapter offers Retry.
      throw new ComposedTransportError(
        "capture_failed",
        "The microphone could not start recording. Turn it on again to continue.",
        true,
      );
    }
    // The first sample runs once the adapter has had a chance to activate this
    // capture generation. Periodic samples follow.
    scheduleGateSample(0);

    /**
     * Take the final blob from one recorder. `alreadyStopping` means its
     * `stop()` was already requested and only the stop event is outstanding.
     */
    function waitForFinalBlob(
      target: BatchSegment,
      alreadyStopping: boolean,
    ): Promise<Blob | null> {
      if (target.finished) return Promise.resolve(null);
      return new Promise<Blob | null>((resolve) => {
        target.finalizer = resolve;
        if (alreadyStopping) return;
        clearRotation(target);
        if (segment === target) segment = null;
        if (target.recorder.state === "inactive") {
          // No stop event is coming for a recorder that never started.
          target.finalizer = null;
          target.finished = true;
          resolve(assembleSegment(target));
          return;
        }
        closing.add(target);
        try {
          target.recorder.stop();
        } catch {
          closing.delete(target);
          target.finalizer = null;
          target.finished = true;
          resolve(assembleSegment(target));
        }
      });
    }

    async function finalWindow(
      target: BatchSegment,
      alreadyStopping: boolean,
    ): Promise<BatchWindow | null> {
      const outcome = await trackedTimeout(
        waitForFinalBlob(target, alreadyStopping),
        finalizeTimeoutMs,
      );
      if (outcome.timedOut) target.finalizer = null;
      const blob = outcome.timedOut ? null : (outcome.value ?? null);
      if (!blob || blob.size === 0) return null;
      return {
        blob,
        mimeType: recorderWindowMime(blob.type, undefined),
      };
    }

    /**
     * Stop recording and return its candidate-only trailing recording.
     *
     * Mute itself closes the gate episode, it never opens one: a gate reading
     * taken here cannot make a probe eligible, so a window whose gate only
     * turned active at mute is discarded rather than uploading playback as the
     * candidate's answer.
     */
    function releaseCapture(): Promise<BatchWindow | null> {
      if (released) return released;
      stopped = true;
      released = (async () => {
        try {
          stopGateSample();
          // A recorder can be mid-stop when mute arrives. Its closing flush is
          // candidate audio, so keep it reachable and deliver it exactly once:
          // earlier closings become their own windows, the newest becomes the
          // capture-wide tail. Waiting here also means the stop handler cannot
          // start a second recorder behind this finalize's back.
          const pending = [...closing];
          const live = segment;
          segment = null;
          const tail = live ?? pending.pop() ?? null;
          for (const target of pending) {
            const window = await finalWindow(target, true);
            if (window && !discarded) void submitWindow(window.blob);
          }
          if (!tail) return null;
          // A live recorder is stopped here; an already-closing one only waits
          // for its stop event.
          return await finalWindow(tail, tail !== live);
        } finally {
          // Release the microphone as soon as the recorder flush is over,
          // before any transcription upload is awaited.
          stopTracks(mediaStream);
        }
      })();
      return released;
    }

    async function waitForInflight(): Promise<void> {
      if (inflight.size === 0) return;
      // Every request has its own deadline; this bound only stops a fetch
      // implementation that ignores its signal from holding mute open.
      await trackedTimeout(
        Promise.allSettled([...inflight]),
        transcribeTimeoutMs,
      );
    }

    function combineRetained(tail: BatchLine | null): BatchLine | null {
      const text = [
        ...retainedLines.map((line) => line.text),
        ...(tail ? [tail.text] : []),
      ]
        .join(" ")
        .trim();
      if (!text) return null;
      return { text, itemId: createItemId() };
    }

    /**
     * Upload the recordings whose transcription failed, in capture order. Each
     * success settles its original slot, so later text keeps its place; a
     * failure leaves the window pending and rejects finalization.
     */
    async function retryPendingWindows(): Promise<void> {
      while (pendingWindows.length > 0) {
        const next = pendingWindows[0]!;
        const line = await transcribeWindow(next.blob);
        pendingWindows.shift();
        deliverer.settle(next.sequence, line);
      }
    }

    async function uploadRetained(): Promise<BatchLine | null> {
      // A truncated answer must never be saved, so every failed earlier window
      // is retried before the trailing recording is combined.
      await retryPendingWindows();
      const tail = retainedTail;
      // A throw leaves `retainedTail` and `retainedLines` in place, so a
      // retried finalize can upload the same recording instead of declaring
      // the answer empty.
      const line = tail ? await transcribeWindow(tail.blob) : null;
      retainedTail = null;
      finalized = true;
      const combined = combineRetained(line);
      retainedLines.length = 0;
      return combined;
    }

    async function attemptFinalize(): Promise<BatchLine | null> {
      const tail = await releaseCapture();
      if (tail) retainedTail = tail;
      // Earlier windows may still be uploading when mute arrives. Waiting for
      // them puts their text in `retainedLines` before the tail is combined.
      await waitForInflight();
      if (discarded) return null;
      try {
        return await uploadRetained();
      } catch (cause) {
        // A discard during finalize is a cancelled answer, not a failure.
        if (discarded) return null;
        throw cause;
      }
    }

    /** Retry the retained trailing recording after an earlier failure. */
    function startRetry(): Promise<BatchLine | null> {
      if (discarded || finalized) return Promise.resolve(null);
      if (retryFinalize) return Promise.resolve(null);
      const run = attemptFinalize().finally(() => {
        retryFinalize = null;
      });
      retryFinalize = run;
      return run;
    }

    function takeTail(): Promise<BatchLine | null> {
      if (discarded || finalized) return Promise.resolve(null);
      if (firstFinalize) {
        // Only the first call may take the transcript. A later call retries a
        // failed upload, but never receives text that was already returned.
        return firstFinalize.then(
          () => (discarded || finalized ? null : startRetry()),
          () => (discarded || finalized ? null : startRetry()),
        );
      }
      firstFinalize = attemptFinalize();
      return firstFinalize;
    }

    async function discardCapture(): Promise<void> {
      discarded = true;
      uploadController.abort();
      await releaseCapture();
    }

    return {
      async finalize(finalizeOptions) {
        if (discarded || finalizeOptions.signal.aborted) return null;
        const abortUploads = () => uploadController.abort();
        finalizeOptions.signal.addEventListener("abort", abortUploads, {
          once: true,
        });
        try {
          // Batch recordings are complete files, but the trailing episode is
          // only flushed when its recorder stops. Return its transcript here:
          // the adapter invalidates caption callbacks before finalizing.
          return await takeTail();
        } finally {
          finalizeOptions.signal.removeEventListener("abort", abortUploads);
        }
      },
      async stop() {
        await discardCapture();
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
      return speak(utterance, speakOptions);
    },

    async startCapture(
      handlers,
      captureOptions,
    ): Promise<ComposedCaptureSession> {
      if (disposed) throw disposedError();
      if (captureOptions.signal.aborted) throw abortedError();
      // Finalize leaves its session owning provider resources until stop(). A
      // restart (the adapter's discardSpoken cycle) must not inherit them, so
      // release the previous session first. stop() stays idempotent.
      const previous = activeCapture;
      if (previous) {
        activeCapture = null;
        try {
          await previous.stop();
        } catch {
          // Already torn down; the restart still proceeds.
        }
      }
      const controller = newController(captureOptions.signal);
      let mediaStream: MediaStream | null = null;
      try {
        mediaStream = await getUserMedia({
      audio: micDeviceId ? { deviceId: { exact: micDeviceId } } : true,
    });
        if (disposed || controller.signal.aborted) {
          stopTracks(mediaStream);
          throw disposed ? disposedError() : abortedError();
        }
        // The review recording mixes this exact capture, so the candidate's
        // voice and the interviewer's playback share one timeline.
        options.onCaptureStream?.(mediaStream);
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
        const capture = activeCapture;
        activeCapture = null;
        if (capture) {
          try {
            // Do not clear the scheduled timers before this: a batch capture
            // whose recorder never delivers its `stop` event settles that
            // flush with its own bounded timeout and only then releases the
            // tracks. Clearing the timer first would leave both waits pending
            // forever.
            await capture.stop();
          } catch {
            // Idempotent teardown: a second caller still resolves.
          }
        }
        // Timers scheduled by the capture teardown (its DELETE and its bounded
        // flush) are settled now, so release whatever is still armed.
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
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
        options.onCaptureStream?.(null);
        options.onPlaybackStream?.(null);
        playbackTap = null;
        const context = audioContext;
        audioContext = null;
        if (context) await context.close().catch(() => undefined);
      })();
      return disposePromise;
    },
  };

  return transport;
}
