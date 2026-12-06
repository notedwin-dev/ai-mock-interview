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
  TurnSource,
} from "../contract";

/** Interviewer line returned by a transport opening or a turn. */
export interface ComposedUtterance {
  text: string;
  /** Stable identity for the transcript line, when the surface has one. */
  itemId?: string;
  /**
   * Opaque speech handle understood by the transport that produced it (for the
   * interviewer this is the persisted message sequence number; for the planner
   * it may be absent because the speech route takes text). The adapter never
   * reads or compares it.
   */
  speech?: unknown;
}

export interface ComposedOpening {
  /** Interviewer utterances in speaking order. At least the opening line. */
  utterances: ComposedUtterance[];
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
  /** Stop capture and release the relay, SSE, uploader and microphone. */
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
   */
  speak(
    utterance: ComposedUtterance,
    options: { signal: AbortSignal },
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
 */
export interface PendingCommit {
  text: string;
  source: TurnSource;
  id: string;
}

export function nextCommitIdentity(
  pending: PendingCommit | null,
  text: string,
  source: TurnSource,
  createId: () => string,
): PendingCommit {
  if (pending && pending.text === text && pending.source === source) {
    return pending;
  }
  return { text, source, id: createId() };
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
  let capture: ComposedCaptureSession | null = null;
  let captureGeneration = 0;
  /** Segment suppressed because `finalize` will submit it itself. */
  const suppressedFinals = new Map<string, number>();
  let pendingCommit: PendingCommit | null = null;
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

  function takeSuppressed(key: string): boolean {
    const count = suppressedFinals.get(key);
    if (!count) return false;
    if (count <= 1) suppressedFinals.delete(key);
    else suppressedFinals.set(key, count - 1);
    return true;
  }

  function suppressFinal(line: { text: string; itemId?: string }): void {
    const key = line.itemId ?? line.text.trim();
    suppressedFinals.set(key, (suppressedFinals.get(key) ?? 0) + 1);
  }

  async function speakAll(utterances: ComposedUtterance[]): Promise<void> {
    if (utterances.length === 0) return;
    speaking = true;
    emit({ type: "speaking", speaking: true });
    emitStatus("speaking");
    for (const utterance of utterances) {
      if (disposed || !utterance.text.trim()) continue;
      const controller = beginAbort();
      try {
        // Streamed first, unary only when the stream is refused: the transport
        // owns that order, the adapter never retries or switches provider.
        await port().speak(utterance, { signal: controller.signal });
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
    speaking = false;
    emit({ type: "speaking", speaking: false });
  }

  async function postTurn(
    rawText: string,
    source: TurnSource,
    signal: AbortSignal,
  ): Promise<void> {
    const text = rawText.trim();
    if (!text) return;

    const identity = nextCommitIdentity(pendingCommit, text, source, createId);
    pendingCommit = identity;
    emitStatus("thinking");

    let reply: ComposedReply;
    try {
      reply = await port().submitTurn(
        {
          text,
          source,
          idempotencyKey: identity.id,
        },
        { signal },
      );
    } catch (cause) {
      // Keep the key: a hook retry with the same answer must be deduplicated by
      // the server even if the first request was actually persisted.
      throw fail(cause, COMPOSED_ERROR_FALLBACKS.turn);
    }

    pendingCommit = null;
    emit({ type: "turnCommitted", text, source, id: identity.id });

    for (const utterance of reply.utterances) {
      if (!utterance.text.trim()) continue;
      emit({
        type: "reply",
        text: utterance.text,
        ...(utterance.itemId ? { itemId: utterance.itemId } : {}),
      });
    }
    await speakAll(reply.utterances);

    if (reply.endCall && !readyToFinish) {
      readyToFinish = true;
      emit({ type: "readyToFinish" });
      emitStatus("ready");
      return;
    }
    emitStatus("listening");
  }

  async function captureFinalize(
    session: ComposedCaptureSession,
    signal: AbortSignal,
  ): Promise<string | null> {
    try {
      const line = await session.finalize({ signal });
      const text = flushableText(line);
      if (line && text) suppressFinal(line);
      return text;
    } catch (cause) {
      // Never leave the microphone running because transcription failed.
      if (!disposed) {
        emitError(mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.flush));
      }
      return null;
    }
  }

  function captureHandlers(generation: number): ComposedCaptureHandlers {
    return {
      isRelayActive: () =>
        micRelayActive({
          relayStopped: generation !== captureGeneration,
          stale: generation !== captureGeneration,
          speaking,
        }),
      onCaption: (line) => {
        if (generation !== captureGeneration) return;
        const text = line.text;
        if (!text.trim()) return;
        if (line.final) {
          const key = line.itemId ?? text.trim();
          if (takeSuppressed(key)) return;
        }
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
        emitError(mapComposedError(cause, COMPOSED_ERROR_FALLBACKS.mic));
      },
    };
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
          if (opening.utterances.length === 0) {
            throw new ComposedTransportError(
              "opening_empty",
              "The interviewer had nothing to say.",
              true,
            );
          }

          emitStatus("ready");
          for (let index = 0; index < opening.utterances.length; index += 1) {
            const utterance = opening.utterances[index];
            if (index === 0) {
              // The greeting is the opening line. The transport may combine it
              // with the first question, as the interviewer opening does.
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
        const controller = beginAbort();
        return postTurn(text, source, controller.signal).finally(() => {
          endAbort(controller);
        });
      });
    },

    async flushSpoken(): Promise<void> {
      if (disposed) return;
      const session = capture;
      if (!session) return;
      const controller = beginAbort();
      try {
        const text = await captureFinalize(session, controller.signal);
        if (!text) return;
        // Contract: muting is a submit, not a delete. Post the words that were
        // already delivered; a rejection reaches the hook so it can retry.
        await enqueueCommit(() => postTurn(text, "voice", controller.signal));
      } finally {
        endAbort(controller);
      }
    },

    setMic(on: boolean): Promise<void> {
      if (disposed) return Promise.resolve();
      return enqueueMic(async () => {
        if (on) {
          if (capture) return;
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
            emitStatus("listening");
          } catch (cause) {
            throw fail(cause, COMPOSED_ERROR_FALLBACKS.mic);
          } finally {
            endAbort(controller);
          }
          return;
        }

        const session = capture;
        if (!session) return;
        capture = null;
        // Invalidate the generation before awaiting so a late window or
        // caption from this session can never commit.
        captureGeneration += 1;
        const controller = beginAbort();
        try {
          // Flush the final partial on stop. This is idempotent with a prior
          // flushSpoken: the transport returns each segment at most once.
          const text = await captureFinalize(session, controller.signal);
          if (text) await enqueueCommit(() => postTurn(text, "voice", controller.signal));
        } catch (cause) {
          if (!disposed) {
            throw fail(cause, COMPOSED_ERROR_FALLBACKS.turn);
          }
        } finally {
          try {
            await session.stop();
          } catch {
            // The capture is already closed; teardown still completes.
          }
          endAbort(controller);
          if (!disposed) emitStatus("ready");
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
      readyToFinish = false;
      suppressedFinals.clear();
      pendingCommit = null;
      // Release listeners as well as media: the hook will resubscribe on a
      // remount. "done" has already been delivered before dispose runs.
      listeners.clear();

      const pendingCapture = capture;
      capture = null;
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
