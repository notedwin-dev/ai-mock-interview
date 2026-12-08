/**
 * Composed conversation adapter: ASR + language turn + TTS over HTTP/SSE.
 *
 * The adapter owns the conversation behaviour. The injected transport owns
 * every provider, wire type, socket, recorder and route detail, so the planner
 * (generation routes) and the interviewer (invitation token routes) run the
 * same behaviour with different transports. Nothing in this file may branch on
 * a provider, a model id or a route.
 *
 * Transport rules that this adapter relies on (and real transports must keep):
 * - `open` returns interviewer utterances only; it never invents a candidate
 *   line. The first utterance is the greeting (and ready question when the
 *   script asks for one), the next ones are the first questions.
 * - `submitTurn` posts exactly once for the supplied idempotency key. A retry
 *   with the same key must not create a second answer.
 * - `speak` tries the streamed route first and the unary route only when the
 *   stream is refused. Any other failure is thrown, never swapped for another
 *   provider.
 * - `startCapture` applies `handlers.isRelayActive()` to every capture window
 *   before forwarding audio, and `finalize` returns the transcript of words
 *   already delivered exactly once (the same segment is not also delivered as
 *   a final caption). `finalize` resolves null when nothing was said.
 * - `dispose` releases the EventSource, fetch AbortControllers, recorder and
 *   audio graph. It is safe to call more than once.
 */

import { micRelayActive } from "@/components/interview/conversation/mic-level";
import type {
  ConversationAdapter,
  ConversationErrorInfo,
  ConversationEvent,
  ConversationKind,
  ConversationStart,
  DiscardResult,
  TurnSource,
} from "../contract";

/** Interviewer line returned by a transport opening or a turn. */
export interface ComposedUtterance {
  text: string;
  /** Stable identity for the transcript line, when the surface has one. */
  itemId?: string;
  /**
   * Assessment unit this line belongs to, when the surface reports one. The
   * adapter carries it to the next answer so a retry that arrives after the
   * server moved to a new question is rejected instead of being attached to
   * the wrong unit.
   */
  unitId?: string | null;
  /**
   * Opaque speech handle understood by the transport that produced it (for the
   * interviewer this is the persisted message sequence number; for the planner
   * it may be absent because the speech route takes text). The adapter never
   * reads or compares it.
   */
  speech?: unknown;
}

/** A persisted turn restored on reload: rendered, never spoken. */
export interface ComposedHistoryTurn {
  speaker: "interviewer" | "candidate";
  text: string;
  itemId?: string;
  /**
   * Assessment unit of an interviewer row, when the surface reports one. A
   * history-only reload has no live utterance to track, so this is what pins
   * the first answer after the reload to the question on screen.
   */
  unitId?: string | null;
}

export interface ComposedOpening {
  /**
   * Interviewer utterances still to be spoken. Empty when the conversation
   * resumes with nothing new to say, in which case `history` carries the
   * transcript the candidate already has.
   */
  utterances: ComposedUtterance[];
  /** Persisted turns, oldest first, restored without speaking them. */
  history?: ComposedHistoryTurn[];
}

export interface ComposedReply {
  utterances: ComposedUtterance[];
  /** True when the surface reports the conversation is complete. */
  endCall: boolean;
}

export interface ComposedOpenInput {
  candidateName: string | null;
  greeting: string;
  asksReady: boolean;
}

export interface ComposedTurnInput {
  text: string;
  source: TurnSource;
  /** Sent to the surface so a retry is deduplicated by the server. */
  idempotencyKey: string;
  /**
   * Assessment unit the answer belongs to. The surface rejects the answer when
   * the conversation has already moved on, so a late retry cannot be attached
   * to the next question.
   */
  expectedUnitId?: string | null;
}

export interface ComposedCaptureHandlers {
  /**
   * Called for every 16 kHz PCM window. False means the window must be dropped
   * (interviewer speaking, capture stopped, or a stale generation).
   */
  isRelayActive: () => boolean;
  /** Partial or final candidate caption. The hook commits a final one. */
  onCaption: (line: {
    text: string;
    itemId?: string;
    final: boolean;
  }) => void;
  /** Capture or transcription failure; visible but not thrown. */
  onError: (cause: unknown) => void;
}

export interface ComposedCaptureSession {
  /**
   * Request the final transcript of words already spoken. Resolves null when
   * the buffer is empty. The returned segment must not also arrive as a final
   * caption from the same session.
   */
  finalize(options: { signal: AbortSignal }): Promise<{
    text: string;
    itemId?: string;
  } | null>;
  /**
   * Stop capture and release the relay, SSE, uploader and microphone. Must also
   * release any server-side stream registration (the planner sends DELETE), so
   * a restart after a discard is not refused during the server's close grace.
   */
  stop(): Promise<void>;
}

/**
 * The surface port. One implementation reads the generation routes, the other
 * reads the invitation token routes; this interface is identical for both.
 */
export interface ComposedTransport {
  open(
    input: ComposedOpenInput,
    options: { signal: AbortSignal },
  ): Promise<ComposedOpening>;
  submitTurn(
    input: ComposedTurnInput,
    options: { signal: AbortSignal },
  ): Promise<ComposedReply>;
  /**
   * Play one interviewer utterance. Stream first; unary only when the stream
   * is refused. Throws on failure; never silently switches provider.
   *
   * `onStart` is called once, when the first audio of this utterance is
   * actually scheduled/playing; it is never called if the utterance fails
   * before playback.
   */
  speak(
    utterance: ComposedUtterance,
    options: { signal: AbortSignal; onStart?: () => void },
  ): Promise<void>;
  startCapture(
    handlers: ComposedCaptureHandlers,
    options: { signal: AbortSignal },
  ): Promise<ComposedCaptureSession>;
  /**
   * Speak the closing line on surfaces where the browser owns the save.
   * Omit it on surfaces where the server owns persistence and already speaks
   * its own terminal line: the absence is a mode, not a failure.
   */
  speakClosing?(closing: string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * The injected selector: the page knows which routes and credentials it has.
 * `kind` is passed so a page can use one function for both surfaces without
 * putting a provider branch in the adapter.
 */
export type ComposedTransportFactory = (
  kind: ConversationKind,
) => ComposedTransport;

/** An expected transport failure. Its message is safe to show. */
export class ComposedTransportError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "ComposedTransportError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** A sanitized failure rethrown to the hook, which owns the retry gesture. */
export class ComposedAdapterError extends Error {
  readonly info: ConversationErrorInfo;

  constructor(info: ConversationErrorInfo) {
    super(info.message);
    this.name = "ComposedAdapterError";
    this.info = info;
  }
}

/**
 * Code the surface uses when an answer belongs to an assessment unit that the
 * conversation has already left. It is a plain string on purpose: the adapter
 * must not depend on a transport constant being deployed at the same time.
 */
const STALE_ANSWER_CODE = "stale_answer";

/**
 * A stale answer is a definitive decision, not a transient failure: the server
 * will never store it, so retrying it can never succeed. Only this exact code
 * is treated as stale. `invalid_state` and an HTTP 409 stay ordinary failures
 * because they may cover a recoverable state.
 */
function isStaleAnswer(cause: unknown): boolean {
  if (cause instanceof ComposedTransportError) {
    return cause.code === STALE_ANSWER_CODE;
  }
  if (cause instanceof ComposedAdapterError) {
    return cause.info.code === STALE_ANSWER_CODE;
  }
  return false;
}

/**
 * Codes a composed transport reports through the capture `onError` handler when
 * the capture pipeline itself is gone, so the session it describes can never
 * deliver another window or finalize again:
 * - `capture_failed`: the interviewer PCM uploader failed (shutdownCapture) or
 *   the interactive session could not be opened;
 * - `bridge_failed`: the interviewer SSE bridge died (shutdownCapture);
 * - `mic_failed`: the planner capture runtime failed (stopRuntime).
 *
 * A window that merely failed to transcribe is NOT in this set: the interviewer
 * batch transport keeps the recording and retries it on finalize, reporting
 * `network_error`, `timeout`, `bad_response` or an HTTP code instead. Only a
 * capture death may invalidate the handle.
 */
const CAPTURE_DEAD_CODES = new Set([
  "capture_failed",
  "bridge_failed",
  "mic_failed",
]);

function isCaptureDeath(cause: unknown): boolean {
  return (
    cause instanceof ComposedTransportError && CAPTURE_DEAD_CODES.has(cause.code)
  );
}

export const COMPOSED_ERROR_FALLBACKS = {
  open: {
    code: "open_failed",
    message: "The conversation could not start.",
    retryable: true,
  },
  turn: {
    code: "turn_failed",
    message: "That answer could not be sent.",
    retryable: true,
  },
  speech: {
    code: "speech_failed",
    message: "The interviewer audio could not be played.",
    retryable: false,
  },
  mic: {
    code: "mic_failed",
    message: "The microphone could not be started.",
    retryable: true,
  },
  flush: {
    code: "flush_failed",
    message: "The last words could not be transcribed.",
    retryable: true,
  },
  finish: {
    code: "finish_failed",
    message: "The conversation could not be closed.",
    retryable: true,
  },
  disposed: {
    code: "disposed",
    message: "The conversation is no longer available.",
    retryable: false,
  },
} as const satisfies Record<string, ConversationErrorInfo>;

const SAFE_CODE = /^[a-z0-9_]{1,64}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function sanitizeMessage(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/**
 * Map a failure to a visible, secret-free event. A transport is trusted only
 * when it throws `ComposedTransportError`; an arbitrary `Error` (a fetch
 * failure, a URL with a token in it, a provider payload) never contributes its
 * message. That is what keeps signed URLs and API keys out of the UI and logs.
 */
export function mapComposedError(
  cause: unknown,
  fallback: ConversationErrorInfo,
): ConversationErrorInfo {
  if (cause instanceof ComposedTransportError) {
    const code = SAFE_CODE.test(cause.code) ? cause.code : fallback.code;
    const message = sanitizeMessage(cause.message) || fallback.message;
    return { code, message, retryable: cause.retryable };
  }
  return { ...fallback };
}

/**
 * Reuse only the key of an attempt that failed. Two genuine answers with the
 * same words after a success must get distinct identities, otherwise the
 * reducer would drop the second one as a replay.
 *
 * The assessment unit is part of the identity, not of the moment the retry is
 * sent: a voice answer that failed on unit U1 and is resent after a typed
 * answer advanced the conversation to U2 must still name U1, or the server
 * would attach (or accept) it against the following question. A genuine new
 * submission binds the unit that is on screen when it is created.
 */
export interface PendingCommit {
  text: string;
  source: TurnSource;
  id: string;
  expectedUnitId?: string | null;
}

export function nextCommitIdentity(
  pending: PendingCommit | null,
  text: string,
  source: TurnSource,
  createId: () => string,
  expectedUnitId?: string | null,
): PendingCommit {
  if (pending && pending.text === text && pending.source === source) {
    return pending;
  }
  return {
    text,
    source,
    id: createId(),
    ...(expectedUnitId !== undefined ? { expectedUnitId } : {}),
  };
}

/** Trimmed text of a mute flush, or null when there is nothing to submit. */
export function flushableText(line: { text: string } | null): string | null {
  if (!line) return null;
  const text = line.text.trim();
  return text.length > 0 ? text : null;
}

export interface ComposedAdapterOptions {
  kind: ConversationKind;
  candidateName: string | null;
  /** Selects the generation routes or the invitation token routes. */
  transport: ComposedTransportFactory;
  /** Identity source for commit/turn ids; injectable for deterministic tests. */
  createId?: () => string;
}

function defaultCreateId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Create the shared composed adapter. The caller passes a transport factory
 * bound to the session (generation id or invitation token); the adapter never
 * sees that binding.
 */
export function createComposedAdapter(
  options: ComposedAdapterOptions,
): ConversationAdapter {
  const createId = options.createId ?? defaultCreateId;
  const listeners = new Set<(event: ConversationEvent) => void>();
  const controllers = new Set<AbortController>();

  let transport: ComposedTransport | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let startPromise: Promise<void> | null = null;
  let finished = false;
  let readyToFinish = false;

  /** Synchronous mirror of the last speaking event; the relay gate reads it. */
  let speaking = false;
  /** Number of interviewer utterances currently audible (opening and replies overlap). */
  let speakingCount = 0;
  let capture: ComposedCaptureSession | null = null;
  /**
   * True when `capture` is a retained session whose finalize was refused. The
   * hook already shows the microphone as off after that failure, so the session
   * must not forward audio any more; it is kept only so the same recording can
   * be finalized again. `session.stop()` would discard the recording, so the
   * relay is closed through the gate instead.
   */
  let captureRetained = false;
  let captureGeneration = 0;
  /**
   * Pin of the assessment unit the current recording was spoken for, plus the
   * identity of the submission that owns it. Captured when the mute (or flush)
   * that keeps the session begins, because a typed answer can advance the
   * conversation while the batch upload is still being retried. The recovered
   * transcript must name the unit the candidate answered, not the one now on
   * screen, or the server would accept an old answer for a new question.
   *
   * The owner is part of the pin because a rejection is not necessarily for the
   * recording that holds it: an older owed answer (or a stale voice caption) can
   * be rejected while a newer mute is still uploading. Only the rejection that
   * belongs to the pin may release it, so the newer recording keeps the unit it
   * was muted on. A non-null pin also means "already claimed": a second mute
   * (or flush) while the first upload is still pending reuses the pin rather
   * than rebinding the same recording to a unit that arrived in the meantime.
   */
  let retainedUnit: { unitId: string | null; owner: number } | null = null;
  /** Monotonic pin owner; separate from `createId` so it never names a turn. */
  let retainedUnitOwnerSeq = 0;
  let pendingCommit: PendingCommit | null = null;
  /**
   * A finalized voice answer whose submission failed and that is still owed to
   * the server. It is kept separately from `pendingCommit` so a typed
   * submission cannot erase it: a typed success clears the in-flight identity,
   * never the words the candidate already spoke.
   */
  let owedVoice: PendingCommit | null = null;
  /** Assessment unit of the question on screen; sent with the next answer. */
  let currentUnitId: string | null = null;
  let commitChain: Promise<unknown> = Promise.resolve();
  let micChain: Promise<unknown> = Promise.resolve();

  function emit(event: ConversationEvent): void {
    if (disposed && event.type !== "done") return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A listener must not break delivery to the others or the adapter.
      }
    }
  }

  function emitStatus(value: Extract<ConversationEvent, { type: "status" }>["status"]): void {
    emit({ type: "status", status: value });
  }

  function emitError(info: ConversationErrorInfo, withStatus = true): void {
    emit({ type: "error", error: info });
    if (withStatus) emitStatus("error");
  }

  function fail(
    cause: unknown,
    fallback: ConversationErrorInfo,
    withStatus = true,
  ): ComposedAdapterError {
    if (cause instanceof ComposedAdapterError) return cause;
    const info = mapComposedError(cause, fallback);
    if (!disposed) emitError(info, withStatus);
    return new ComposedAdapterError(info);
  }

  function port(): ComposedTransport {
    if (!transport) transport = options.transport(options.kind);
    return transport;
  }

  function beginAbort(): AbortController {
    const controller = new AbortController();
    controllers.add(controller);
    return controller;
  }

  function endAbort(controller: AbortController): void {
    controllers.delete(controller);
  }

  function enqueueCommit<T>(task: () => Promise<T>): Promise<T> {
    const run = commitChain.then(task, task);
    commitChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function enqueueMic<T>(task: () => Promise<T>): Promise<T> {
    const run = micChain.then(task, task);
    micChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function speakAll(utterances: ComposedUtterance[]): Promise<void> {
    if (utterances.length === 0) return;
    // The opening and a typed-answer reply run on separate queues and can be
    // audible together. Count active calls so the first one to finish does not
    // open the mic relay while another may still start.
    //
    // Nothing is announced up front. The speech request (network plus the TTS
    // provider's time-to-first-audio) is not speaking: until a transport
    // reports that the first audio of one of these utterances is scheduled,
    // the room keeps its `thinking`/`ready` status and the half-duplex gate
    // stays open because there is nothing to echo yet. The first real start
    // paints the indicator; the flag is cleared only when the last active call
    // finishes, so an utterance that starts later cannot produce a false edge
    // in between.
    speakingCount += 1;
    const announceStart = () => {
      if (disposed || speaking) return;
      speaking = true;
      emit({ type: "speaking", speaking: true });
      emitStatus("speaking");
    };
    try {
      for (const utterance of utterances) {
        if (disposed || !utterance.text.trim()) continue;
        const controller = beginAbort();
        try {
          // Streamed first, unary only when the stream is refused: the transport
          // owns that order, the adapter never retries or switches provider.
          await port().speak(utterance, {
            signal: controller.signal,
            onStart: announceStart,
          });
        } catch (cause) {
          if (!disposed) {
            // Playback failure is visible but does not discard the text or the
            // turn. There is nothing to retry automatically: the words remain on
            // screen and the conversation can continue.
            emitError(mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.speech), false);
          }
        } finally {
          endAbort(controller);
        }
      }
    } finally {
      speakingCount = Math.max(0, speakingCount - 1);
      if (speakingCount === 0) {
        // Only report the stop of a start that was actually announced. If
        // every utterance failed before any audio, there is no false edge to
        // send and the caller restores `listening`/`ready` itself.
        const wasSpeaking = speaking;
        speaking = false;
        if (wasSpeaking) emit({ type: "speaking", speaking: false });
      }
    }
  }

  /**
   * Remembers the assessment unit of the newest interviewer line, so the next
   * answer names it and a late retry cannot land on the following question.
   */
  function trackUnit(lines: readonly ComposedUtterance[]): void {
    for (const line of lines) {
      if (line.unitId) currentUnitId = line.unitId;
    }
  }

  /**
   * Pin the assessment unit of the recording the current mute is uploading.
   * The first caller claims it before its first `await`; a later caller that
   * receives the same (retained) recording reuses the pinned unit (and its
   * owner) and never overwrites it, so an upload that fails is retried for the
   * question the candidate actually answered.
   */
  function claimRetainedUnit(): { unitId: string | null; owner: number } {
    if (!retainedUnit) {
      retainedUnitOwnerSeq += 1;
      retainedUnit = { unitId: currentUnitId, owner: retainedUnitOwnerSeq };
    }
    return retainedUnit;
  }

  function clearRetainedUnit(): void {
    retainedUnit = null;
  }

  /**
   * Release the pin on a stale rejection only when the rejected submission owns
   * it. A newer recording that is still uploading keeps the unit it was muted
   * on, so a late refusal of an older answer can never make that recording post
   * without `expectedUnitId` (or rebound to the question now on screen).
   */
  function releaseRetainedUnit(owner: number | null): void {
    if (owner !== null && retainedUnit?.owner === owner) {
      clearRetainedUnit();
    }
  }

  /**
   * Renders the turns the candidate already saw before a reload. They are
   * shown, never spoken, and never posted again.
   */
  function emitHistory(lines: readonly ComposedHistoryTurn[]): void {
    for (const line of lines) {
      // A history-only reload has no live utterance, so the last restored
      // question's unit is the only thing that can pin the next answer. Without
      // it `postTurn` would omit `expectedUnitId` and the server's stale-unit
      // guard would be skipped for the first answer after the reload.
      if (line.speaker === "interviewer" && line.unitId) {
        currentUnitId = line.unitId;
      }
      const text = line.text.trim();
      if (!text) continue;
      emit({
        type: "caption",
        speaker: line.speaker,
        text,
        final: true,
        ...(line.itemId ? { itemId: line.itemId } : {}),
      });
      if (line.speaker === "candidate") {
        emit({
          type: "turnCommitted",
          text,
          source: "voice",
          ...(line.itemId ? { id: `voice:${line.itemId}` } : {}),
        });
      }
    }
  }

  async function postTurn(
    rawText: string,
    source: TurnSource,
    signal: AbortSignal,
    retained: PendingCommit | null = null,
    retainedOwner: number | null = null,
  ): Promise<void> {
    const text = rawText.trim();
    if (!text) return;

    // An explicit retained identity (a resend of an owed voice answer) keeps its
    // original key and its original assessment unit even when the conversation
    // has moved on. A new submission binds the unit that is on screen now.
    const identity =
      retained ??
      nextCommitIdentity(pendingCommit, text, source, createId, currentUnitId);
    pendingCommit = identity;
    emitStatus("thinking");

    let reply: ComposedReply;
    try {
      reply = await port().submitTurn(
        {
          text,
          source,
          idempotencyKey: identity.id,
          ...(identity.expectedUnitId != null
            ? { expectedUnitId: identity.expectedUnitId }
            : {}),
        },
        { signal },
      );
    } catch (cause) {
      // The server has already left this answer's unit. It can never be stored,
      // so keeping it owed would make every microphone restart resend it, be
      // rejected, and leave capture off for the rest of the session. Discard
      // the answer and the unit it was pinned to instead of retrying them.
      if (source === "voice" && isStaleAnswer(cause)) {
        if (owedVoice?.id === identity.id) owedVoice = null;
        if (pendingCommit === identity) pendingCommit = null;
        releaseRetainedUnit(retainedOwner);
        throw fail(cause, COMPOSED_ERROR_FALLBACKS.turn);
      }
      // Keep the key: a hook retry with the same answer must be deduplicated by
      // the server even if the first request was actually persisted. A voice
      // answer is also owed until it succeeds or is discarded, independently of
      // any typed answer that may commit meanwhile.
      if (source === "voice") owedVoice = identity;
      throw fail(cause, COMPOSED_ERROR_FALLBACKS.turn);
    }

    if (pendingCommit === identity) pendingCommit = null;
    // Only the answer this record describes is settled. A later voice answer
    // succeeding must not mark an earlier owed one as delivered.
    if (source === "voice" && owedVoice?.id === identity.id) owedVoice = null;
    emit({ type: "turnCommitted", text, source, id: identity.id });

    for (const utterance of reply.utterances) {
      if (!utterance.text.trim()) continue;
      emit({
        type: "reply",
        text: utterance.text,
        ...(utterance.itemId ? { itemId: utterance.itemId } : {}),
      });
    }
    // The reply holds the next question, so it names the unit this answer
    // belongs to; a retry that arrives late is rejected by the surface.
    trackUnit(reply.utterances);
    await speakAll(reply.utterances);

    if (reply.endCall && !readyToFinish) {
      readyToFinish = true;
      emit({ type: "readyToFinish" });
      emitStatus("ready");
      return;
    }
    emitStatus("listening");
  }

  /**
   * Finalize the current utterance. Throws when the provider refused the
   * upload: the caller keeps the capture session so a retry can finalize the
   * same audio again instead of losing the only copy of the answer.
   */
  async function finalizeCapture(
    session: ComposedCaptureSession,
    signal: AbortSignal,
  ): Promise<string | null> {
    // The transport contract guarantees the finalized segment is not also
    // delivered as a final caption, so this is the only copy. Nothing is
    // suppressed here: doing so would drop a genuine answer with the same
    // words (or id) from the next capture session.
    const line = await session.finalize({ signal });
    return flushableText(line);
  }

  function captureHandlers(generation: number): ComposedCaptureHandlers {
    return {
      isRelayActive: () =>
        micRelayActive({
          // A refused finalize leaves the session holder's microphone off in
          // the UI; stop forwarding at the same moment. The retained recording
          // is still retryable because the transport owns that buffer, not the
          // relay.
          relayStopped: captureRetained || generation !== captureGeneration,
          stale: generation !== captureGeneration,
          speaking,
        }),
      onCaption: (line) => {
        if (generation !== captureGeneration || captureRetained) return;
        const text = line.text;
        if (!text.trim()) return;
        emit({
          type: "caption",
          speaker: "candidate",
          text,
          ...(line.itemId ? { itemId: line.itemId } : {}),
          final: line.final,
        });
      },
      onError: (cause) => {
        if (generation !== captureGeneration) return;
        // A capture death is not a failed turn. The transport has already shut
        // its own session down (and keeps retrying only what it can retry), so
        // holding this handle would make a later `setMic(true)` return early
        // and report the microphone as on while nothing is recording. Drop the
        // dead handle and its unit pin so that retry opens a real new capture;
        // the transport owns the teardown, so it is not stopped here again.
        //
        // A retained recording is the only copy of an answer, so it is kept for
        // the next finalize, and a separately owed voice answer is never touched.
        if (isCaptureDeath(cause) && !captureRetained) {
          capture = null;
          clearRetainedUnit();
          // A late window or caption from the dead session must not commit.
          captureGeneration += 1;
        }
        emitError(mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.mic));
      },
    };
  }

  /**
   * Re-send the last voice answer whose submission failed. Finalize already
   * consumed the transcript, so the retained text is the only copy; reusing its
   * identity keeps a server retry deduplicated by the idempotency key. A typed
   * failure is left to the hook, which retries through `commitTurn`.
   *
   * The identity is re-checked inside the commit queue: `flushSpoken` and a
   * mute can queue a retry for the same answer at the same time. If the first
   * one succeeds it clears the record, and the second must skip instead of
   * posting the same words under a fresh key (which the server would store as a
   * second answer).
   */
  async function retryPendingVoice(): Promise<void> {
    if (disposed) return;
    const owed = owedVoice;
    if (!owed) return;
    const controller = beginAbort();
    try {
      await enqueueCommit(async () => {
        if (disposed) return;
        const current = owedVoice;
        if (!current || current.id !== owed.id) return;
        try {
          await postTurn(current.text, "voice", controller.signal, current);
        } catch (cause) {
          // postTurn already discarded a stale answer (and its pinned unit).
          // Swallowing it here lets the caller continue: a microphone restart
          // must open capture instead of failing forever on an answer the
          // server will never accept.
          if (!isStaleAnswer(cause)) throw cause;
        }
      });
    } finally {
      endAbort(controller);
    }
  }

  /**
   * Submit a transcript recovered from a capture session. The unit is the one
   * active when mute began, not the one on screen when the upload finally
   * completed: a typed answer may have advanced the conversation meanwhile, and
   * the old words must not be attached to the new question. Identity is built
   * inside the commit queue so an earlier failed attempt keeps its key.
   */
  function postCaptured(
    text: string,
    unitId: string | null,
    signal: AbortSignal,
    owner: number | null,
  ): Promise<void> {
    return enqueueCommit(() => {
      const identity = nextCommitIdentity(
        pendingCommit,
        text,
        "voice",
        createId,
        unitId,
      );
      return postTurn(text, "voice", signal, identity, owner);
    });
  }

  /**
   * Settle a retained (refused-finalize) session before a fresh capture can
   * start. Only one capture may exist per transport, and stopping the retained
   * session without finalizing would destroy the only copy of those words. The
   * hook shows the microphone as off after the refusal, so while the recording
   * is retained the gate stops forwarding audio (`captureHandlers`) and the
   * microphone can only come back on after this submit succeeds.
   */
  async function settleRetainedCapture(): Promise<void> {
    const session = capture;
    if (!session) return;
    // The pin was claimed when the refused mute began, before a typed answer
    // could advance the conversation. Read it, not the current unit, and keep
    // its owner with the submission so only its own rejection can release it.
    const pin = retainedUnit;
    const unitId = pin?.unitId ?? null;
    const owner = pin?.owner ?? null;
    const controller = beginAbort();
    try {
      let text: string | null;
      try {
        text = await finalizeCapture(session, controller.signal);
      } catch (cause) {
        // Still refused: keep the session (and its recording) for the next
        // retry, and keep the microphone off in the UI by rejecting.
        throw fail(cause, COMPOSED_ERROR_FALLBACKS.flush);
      }
      // The recording is consumed; release the transport registration before
      // starting another capture or the next start would be capture_busy.
      capture = null;
      captureRetained = false;
      clearRetainedUnit();
      captureGeneration += 1;
      try {
        await session.stop();
      } catch {
        // The capture is already closed; teardown still completes.
      }
      if (text && !disposed) {
        try {
          await postCaptured(text, unitId, controller.signal, owner);
        } catch (cause) {
          // A stale answer is definitive: postTurn has already reported it and
          // dropped the record, so swallowing it here lets this same enable go
          // on to startCapture (as retryPendingVoice does). A transient failure
          // still rejects so Retry can resend the same key and unit.
          if (!isStaleAnswer(cause)) throw cause;
        }
      }
    } finally {
      endAbort(controller);
    }
  }

  function releaseControllers(): void {
    for (const controller of controllers) controller.abort();
    controllers.clear();
  }

  const adapter: ConversationAdapter = {
    kind: options.kind,

    start(input: ConversationStart): Promise<void> {
      if (disposed) {
        return Promise.reject(
          fail(new Error("disposed"), COMPOSED_ERROR_FALLBACKS.disposed, false),
        );
      }
      if (startPromise) return startPromise;

      const run = async (): Promise<void> => {
        // The opening can be queued behind another microphone action; if the
        // adapter was disposed meanwhile, do not allocate a controller or open
        // a conversation after teardown.
        if (disposed) {
          throw fail(new Error("disposed"), COMPOSED_ERROR_FALLBACKS.disposed, false);
        }
        const controller = beginAbort();
        try {
          emitStatus("connecting");
          const opening = await port().open(
            {
              candidateName: input.candidateName ?? options.candidateName,
              greeting: input.greeting,
              asksReady: input.asksReady,
            },
            { signal: controller.signal },
          );
          // A reload resumes a conversation that already has a transcript and
          // nothing new to say; that is a valid opening, not an empty one.
          const history = opening.history ?? [];
          if (opening.utterances.length === 0 && history.length === 0) {
            throw new ComposedTransportError(
              "opening_empty",
              "The interviewer had nothing to say.",
              true,
            );
          }

          if (history.length > 0) emitHistory(history);
          trackUnit(opening.utterances);

          emitStatus("ready");
          for (let index = 0; index < opening.utterances.length; index += 1) {
            const utterance = opening.utterances[index];
            if (index === 0 && history.length === 0) {
              // The greeting is the opening line. The transport may combine it
              // with the first question, as the interviewer opening does. When
              // history is restored the call is already open, so the next line
              // is a reply to a pinned unit rather than a fresh opening.
              emit({ type: "opening", text: utterance.text });
            } else {
              emit({
                type: "reply",
                text: utterance.text,
                ...(utterance.itemId ? { itemId: utterance.itemId } : {}),
              });
            }
          }
          await speakAll(opening.utterances);
          if (!disposed) emitStatus("listening");
        } catch (cause) {
          startPromise = null;
          throw fail(cause, COMPOSED_ERROR_FALLBACKS.open);
        } finally {
          endAbort(controller);
        }
      };

      startPromise = enqueueMic(run);
      return startPromise;
    },

    commitTurn(text: string, source: TurnSource): Promise<void> {
      if (disposed) {
        return Promise.reject(
          fail(new Error("disposed"), COMPOSED_ERROR_FALLBACKS.disposed, false),
        );
      }
      return enqueueCommit(() => {
        // A submission queued behind an in-flight one must not start after
        // teardown: dispose aborted the earlier controller, not this one.
        if (disposed) {
          return Promise.reject(
            fail(new Error("disposed"), COMPOSED_ERROR_FALLBACKS.disposed, false),
          );
        }
        const controller = beginAbort();
        return postTurn(text, source, controller.signal).finally(() => {
          endAbort(controller);
        });
      });
    },

    async flushSpoken(): Promise<void> {
      if (disposed) return;
      const session = capture;
      if (!session) {
        // The transcript was already consumed by an earlier flush; if that
        // submission failed, the retained words are still owed to the server.
        await retryPendingVoice();
        return;
      }
      // Mute starts now: the transcript belongs to the unit on screen at this
      // moment, even if a typed answer advances the unit before the upload
      // finishes or a retry recovers the retained recording. The first caller
      // pins it before its first await; a later caller reuses that pin instead
      // of rebinding the same recording to the new question.
      const pin = claimRetainedUnit();
      const controller = beginAbort();
      try {
        let text: string | null;
        try {
          text = await finalizeCapture(session, controller.signal);
        } catch (cause) {
          // Keep the capture session: the words only exist in the provider
          // buffer, and dropping the session would destroy them. A retry calls
          // finalize again on the same session. The relay is closed while the
          // session is retained, matching the microphone the hook shows as off.
          captureRetained = true;
          throw fail(cause, COMPOSED_ERROR_FALLBACKS.flush);
        }
        // The recording is consumed, so the pin belongs to no live upload. The
        // next flush is a new answer and must claim the unit on screen then.
        clearRetainedUnit();
        if (text) {
          // Contract: muting is a submit, not a delete. Post the words that were
          // already delivered; a rejection reaches the hook so it can retry.
          await postCaptured(text, pin.unitId, controller.signal, pin.owner);
          return;
        }
      } finally {
        endAbort(controller);
      }
      // Finalize returned nothing: either silence or a transcript that an
      // earlier flush consumed before its submission failed.
      await retryPendingVoice();
    },

    setMic(on: boolean): Promise<void> {
      if (disposed) return Promise.resolve();
      return enqueueMic(async () => {
        // Do not touch providers or start capture when this task runs after
        // disposal, even though the call that queued it saw a live adapter.
        if (disposed) return;
        if (on) {
          if (capture) {
            if (!captureRetained) return;
            // Turning the microphone back on after a refused mute first
            // submits the retained answer; a second capture cannot start while
            // the transport still holds this one.
            await settleRetainedCapture();
            if (disposed) return;
          }
          // An answer whose transcription succeeded but whose submission failed
          // is still owed after the capture was released. Resend it with its
          // original key and unit before a new capture opens; otherwise the
          // restart skips it and a later failed answer can replace it.
          await retryPendingVoice();
          if (disposed) return;
          const controller = beginAbort();
          try {
            const generation = captureGeneration + 1;
            const session = await port().startCapture(
              captureHandlers(generation),
              { signal: controller.signal },
            );
            if (disposed || generation !== captureGeneration + 1) {
              await session.stop();
              return;
            }
            captureGeneration = generation;
            capture = session;
            captureRetained = false;
            clearRetainedUnit();
            emitStatus("listening");
          } catch (cause) {
            throw fail(cause, COMPOSED_ERROR_FALLBACKS.mic);
          } finally {
            endAbort(controller);
          }
          return;
        }

        const session = capture;
        if (!session) {
          // A retry of a mute whose transcript was already consumed by the
          // failed flush must resend that answer, not drop it.
          await retryPendingVoice();
          return;
        }

        const controller = beginAbort();
        // Mute starts now: the recording answers the unit on screen at this
        // moment, even if a typed answer advances the unit before the upload
        // is retried. The first caller pins it before its first await; a later
        // caller reuses the pin rather than rebinding the same recording.
        const pin = claimRetainedUnit();
        let text: string | null;
        try {
          text = await finalizeCapture(session, controller.signal);
        } catch (cause) {
          endAbort(controller);
          // Finalize is the upload. If it is refused the session is kept: it
          // holds the only copy of the answer, so a later mute can finalize the
          // same audio again instead of making the candidate speak again.
          // The hook reports the microphone as off after this rejection, so
          // mark the session retained to close its relay gate at the same time.
          captureRetained = true;
          throw fail(cause, COMPOSED_ERROR_FALLBACKS.flush);
        }

        let failure: unknown = null;
        try {
          // The upload succeeded, so release the microphone before waiting on
          // the turn request or its reply: a stalled submit must not leave
          // capture open after mute.
          capture = null;
          captureRetained = false;
          clearRetainedUnit();
          captureGeneration += 1;
          try {
            await session.stop();
          } catch {
            // The capture is already closed; teardown still completes.
          }

          if (text && !disposed) {
            try {
              await postCaptured(text, pin.unitId, controller.signal, pin.owner);
            } catch (cause) {
              // postTurn retained the text and its original key as the owed
              // voice answer, so the hook's Retry can resend it.
              failure = cause;
            }
          } else if (!text) {
            await retryPendingVoice();
          }
        } finally {
          endAbort(controller);
          if (!disposed) emitStatus("ready");
        }
        if (failure && !disposed) {
          throw fail(failure, COMPOSED_ERROR_FALLBACKS.turn);
        }
      });
    },

    stopCapture(): Promise<void> {
      if (disposed) return Promise.resolve();
      return enqueueMic(async () => {
        if (disposed) return;
        const session = capture;
        if (!session) return;
        // Invalidate the generation before awaiting so a late window or
        // caption from this session can never commit.
        capture = null;
        captureRetained = false;
        clearRetainedUnit();
        captureGeneration += 1;
        try {
          await session.stop();
        } catch {
          // The capture is already closed; teardown still completes.
        }
      });
    },

    discardSpoken(itemId?: string): Promise<DiscardResult> {
      // Contract v7 names the utterance the hook has on screen, because a held
      // final can be replaced by a newer partial. This adapter discards the
      // whole capture buffer, which is one provider stream whatever caption is
      // visible, so there is no per-utterance buffer to select: the argument is
      // accepted and intentionally unused.
      void itemId;
      return enqueueMic(async (): Promise<DiscardResult> => {
        if (disposed) return { resumed: false };
        const session = capture;
        if (!session) return { resumed: false };
        // Both transports close the provider session when they finalize: the
        // planner deletes its bridge and the interviewer stops its recorder, so
        // listening does not survive a finalize. Release the old session and
        // start a new one, or speech started after the typed answer is lost.
        //
        // The words are not needed, so stop rather than finalize: finalize
        // also closes the relay but leaves the transport's capture registered
        // (the planner then rejects the restart as capture_busy), and it pays
        // for a transcription that would be thrown away. Invalidate the
        // generation first so no late window or caption from this session can
        // commit while it is being stopped. A separately owed voice answer is
        // untouched: this discards only the current buffer.
        //
        // The transport's stop() is also responsible for releasing the
        // server-side stream slot (the planner sends DELETE). A stream that is
        // only closed by the browser stays registered for the server's grace
        // window; two such discards would make the restart a stream_limit. The
        // adapter cannot send that request without transcribing the audio.
        capture = null;
        captureRetained = false;
        clearRetainedUnit();
        captureGeneration += 1;
        const controller = beginAbort();
        try {
          try {
            await session.stop();
          } catch {
            // The capture is already closed; the restart below still runs.
          }
          if (disposed) return { resumed: false };
          const generation = captureGeneration + 1;
          try {
            const next = await port().startCapture(
              captureHandlers(generation),
              { signal: controller.signal },
            );
            if (disposed || generation !== captureGeneration + 1) {
              await next.stop();
              return { resumed: false };
            }
            captureGeneration = generation;
            capture = next;
            captureRetained = false;
            clearRetainedUnit();
            return { resumed: true };
          } catch (cause) {
            // Capture failed to restart. The typed answer is unaffected, and the
            // hook can start the microphone again. Reporting the failure here
            // (rather than from the result) keeps the retryable microphone
            // error that the hook uses to offer that retry.
            if (!disposed) {
              emitError(
                mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.mic),
                true,
              );
            }
            return { resumed: false };
          }
        } finally {
          endAbort(controller);
        }
      });
    },

    async finish(closing: string): Promise<void> {
      // The hook calls finish() only after script.complete() resolved (see
      // contract.ts). This adapter must not save, retry or claim completion.
      //
      // Closing ownership rule: the closing is spoken once, by whoever owns
      // the save. The planner browser owns complete(), so its transport
      // provides speakClosing and speaks it. The interviewer server owns
      // persistence and speaks its own terminal line, so its transport omits
      // speakClosing and the browser must NOT speak a second closing. A
      // missing speakClosing is therefore the server-owned mode, never an
      // error. Do not "fix" it by adding an arbitrary-text TTS route.
      if (disposed) return;
      if (finished) return;
      finished = true;
      emitStatus("finishing");
      try {
        await port().speakClosing?.(closing);
      } catch (cause) {
        if (!disposed) {
          emitError(
            mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.finish),
            false,
          );
        }
      }
      if (disposed) return;
      emitStatus("done");
      emit({ type: "done" });
      await adapter.dispose();
    },

    subscribe(listener: (event: ConversationEvent) => void): () => void {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
      speaking = false;
      speakingCount = 0;
      readyToFinish = false;
      pendingCommit = null;
      owedVoice = null;
      // Release listeners as well as media: the hook will resubscribe on a
      // remount. "done" has already been delivered before dispose runs.
      listeners.clear();

      const pendingCapture = capture;
      capture = null;
      captureRetained = false;
      clearRetainedUnit();
      captureGeneration += 1;
      releaseControllers();

      disposePromise = (async () => {
        if (pendingCapture) {
          try {
            await pendingCapture.stop();
          } catch {
            // Ignore a socket that is already closed.
          }
        }
        if (transport) {
          try {
            await transport.dispose();
          } catch {
            // Idempotent teardown: a second caller still resolves.
          }
        }
      })();
      return disposePromise;
    },
  };

  // Listeners stay subscribed until dispose, so "done" is always observable.
  return adapter;
}
