import { jsonError } from "@/lib/api/respond";
import {
  isLiveTranscribeRoute,
  openLiveTranscription,
  type LiveTranscriptionSession,
} from "@/lib/ai/live-transcribe";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { createStreamOrder } from "@/lib/interview/stream-order";
import { resolveForOutboundCall } from "@/lib/providers/config";
import { ASR_STREAM_MAX_AGE_MS } from "@/lib/utils/constants";
import { z } from "zod";

/**
 * Streaming ASR bridge for Google's `gemini-3.5-transcribe-live`.
 *
 * GET  -> SSE stream of incremental transcripts (`data: {"text":...}`).
 * POST -> relay a base64 16 kHz PCM audio window into that session.
 * DELETE -> signal end of speech and close the session.
 *
 * The browser never holds the provider key; it lives only in this module's
 * session map for the lifetime of one stream. Session ownership, admission,
 * readiness, ordering and teardown are all enforced here at the server edge.
 */
interface StreamSession {
  id: string;
  session: LiveTranscriptionSession;
  /** Interview that owns the invitation used to open this bridge. */
  sessionId: string;
  createdAt: number;
  push: (value: string) => void;
  closeSse: () => void;
  removeAbort: () => void;
  closeTimer?: ReturnType<typeof setTimeout>;
  endRequested: boolean;
  /** PCM windows keyed by server arrival order, drained ascending. */
  queued: Map<number, string>;
  drainInFlight: Promise<void> | null;
}

const streams = new Map<string, StreamSession>();
// PR #14's shared ASR_STREAM_MAX_AGE_MS is the single source of truth for the
// stream age ceiling (same value as a local constant, no duplicate literal).
/** Per-process bound; a stale stream may overlap one reconnect. */
const MAX_STREAMS_PER_INTERVIEW = 2;
const FINALIZE_TIMEOUT_MS = 2000;
const CLIENT_CLOSE_GRACE_MS = 5000;
const MAX_AUDIO_BASE64_CHARS = 128 * 1024;
let arrivalCounter = 0;
/**
 * Ranks are assigned synchronously at request entry (no lock), and the stream
 * id is taken from the relay URL so the ordering key is known before any body
 * read. A slow lookup / body read on one bridge therefore can never hold up
 * an unrelated stream, while same-stream windows remain strictly ordered.
 * DELETE additionally waits for earlier ranks on its stream, including any
 * legacy rank that is still parsing.
 */
const arrivalOrder = createStreamOrder();

const audioBase64Schema = z
  .string()
  .min(4)
  .max(MAX_AUDIO_BASE64_CHARS)
  .refine(
    (value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value),
    "Audio is not valid base64.",
  )
  .refine((value) => {
    try {
      // 16 kHz 16-bit mono PCM: decoded length must be an even byte count.
      return atob(value).length % 2 === 0;
    } catch {
      return false;
    }
  }, "Audio does not contain complete PCM samples.");

// The relay URL supplies the ordering key before the body is read. Legacy
// clients that omit it still send the id in the body; a body id is optional
// only when the URL already provided one, and must then match it.
const audioPostSchema = z.object({ streamId: z.uuid().optional(), audioBase64: audioBase64Schema });

function clearCloseTimer(entry: StreamSession) {
  if (entry.closeTimer) {
    clearTimeout(entry.closeTimer);
    entry.closeTimer = undefined;
  }
}

/** One idempotent teardown path for every exit (close, error, cancel, abort, expiry). */
function cleanup(id: string) {
  const entry = streams.get(id);
  if (!entry) return;
  streams.delete(id);
  clearCloseTimer(entry);
  entry.removeAbort();
  entry.session.close();
  // Stop EventSource from silently opening a replacement bridge after a
  // terminal close; an hour is effectively "never" for the browser client.
  entry.push("retry: 3600000\n\n");
  entry.closeSse();
}

function reap() {
  const now = Date.now();
  for (const [id, entry] of streams) {
    if (now - entry.createdAt > ASR_STREAM_MAX_AGE_MS || entry.session.closed) cleanup(id);
  }
}

/** Relay queued PCM in capture (arrival) order, even across overlapping POSTs. */
function drain(entry: StreamSession): Promise<void> {
  if (entry.drainInFlight) return entry.drainInFlight;
  // Reserve the slot before the loop so a reentrant caller sees it in flight.
  let settle!: () => void;
  let fail!: (error: unknown) => void;
  const run = new Promise<void>((resolve, reject) => {
    settle = () => resolve();
    fail = (error) => reject(error);
  });
  entry.drainInFlight = run;
  try {
    // The loop has no await: everything queued up to now is sent in this tick.
    while (entry.queued.size > 0) {
      const sequence = Math.min(...entry.queued.keys());
      const audio = entry.queued.get(sequence)!;
      entry.queued.delete(sequence);
      if (streams.get(entry.id) === entry) entry.session.sendAudio(audio);
    }
    settle();
  } catch (error) {
    fail(error);
  } finally {
    // Release the slot synchronously, not in a microtask: a window queued by a
    // later POST continuation must start a fresh drain, not await a settled
    // one and go unsent.
    entry.drainInFlight = null;
  }
  return run;
}

async function resolveToken(token: string) {
  const interview = await createDefaultRoomStore().context(token);
  if (!interview || (interview.status !== "scheduled" && interview.status !== "active")) return null;
  return interview;
}

export async function GET(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/asr/stream">,
): Promise<Response> {
  try {
    reap();
    const { token } = await ctx.params;
    const interview = await resolveToken(token);
    if (!interview) return jsonError(404, "invitation_not_found", "This interview link is not available.");
    let resolved;
    try {
      resolved = await resolveForOutboundCall(interview.userId, "asr");
    } catch {
      return jsonError(409, "voice_not_configured", "No speech-recognition provider is enabled.");
    }
    // The bridge always dials Google. Never hand a custom provider's key to it.
    if (!isLiveTranscribeRoute(resolved)) {
      return jsonError(
        409,
        "streaming_not_supported",
        "The configured speech-recognition provider does not support live transcription.",
      );
    }
    // Admission and insertion run without an intervening await, so concurrent
    // requests in this process cannot both pass the check.
    const active = [...streams.values()].filter(
      (entry) => entry.sessionId === interview.sessionId,
    ).length;
    if (active >= MAX_STREAMS_PER_INTERVIEW) {
      return jsonError(429, "stream_limit", "Too many live transcription streams are open.");
    }

    const id = crypto.randomUUID();
    const encoder = new TextEncoder();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
    let sseClosed = false;
    const closeSse = () => {
      if (sseClosed) return;
      sseClosed = true;
      try {
        controllerRef?.close();
      } catch {
        /* already closed */
      }
    };
    let push: (value: string) => void = () => undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller;
        push = (value: string) => {
          if (sseClosed) return;
          try {
            controller.enqueue(encoder.encode(value));
          } catch {
            /* already closed */
          }
        };
        // Google emits several cumulative inputTranscription chunks per
        // utterance. Keep the latest and emit ONE transcript at the turn
        // boundary; the browser must not persist each chunk as a new answer.
        let latestTranscript = "";
        let finalTimer: ReturnType<typeof setTimeout> | null = null;
        let finalPending = false;
        const flushFinal = () => {
          finalTimer = null;
          finalPending = false;
          const text = latestTranscript.trim();
          latestTranscript = "";
          if (text) {
            push(`data: ${JSON.stringify({ type: "transcript", text })}\n\n`);
          }
        };
        const scheduleFinal = () => {
          finalPending = true;
          if (finalTimer) clearTimeout(finalTimer);
          // A short settle window absorbs a final inputTranscription chunk
          // that arrives just after finished/turnComplete.
          finalTimer = setTimeout(flushFinal, 150);
        };
        const clearFinalTimer = () => {
          if (finalTimer) clearTimeout(finalTimer);
          finalTimer = null;
          finalPending = false;
        };
        const session = openLiveTranscription(
          {
            providerName: resolved.providerName,
            providerType: resolved.providerType,
            baseUrl: resolved.baseUrl,
            modelId: resolved.modelId,
            apiKey: resolved.apiKey,
          },
          {
            // Ready is only announced after Gemini's setupComplete, so the
            // first PCM window is never sent into an unready socket.
            onReady: () => push(`data: ${JSON.stringify({ type: "ready", streamId: id })}\n\n`),
            onPartial: (text) => push(`data: ${JSON.stringify({ type: "partial", text })}\n\n`),
            // Cumulative chunks are a live caption only. The final transcript
            // is emitted once, on the provider's finished/turnComplete marker.
            onTranscript: (text) => {
              latestTranscript = text;
              push(`data: ${JSON.stringify({ type: "partial", text })}\n\n`);
              if (finalPending) scheduleFinal();
            },
            onFinal: () => scheduleFinal(),
            // `turnComplete` is not a teardown signal: the provider can emit it
            // before the last transcript segment is delivered. Keep the bridge
            // open for the final transcript; DELETE's bounded timeout is the
            // fallback that closes the session and SSE.
            onError: (message) => {
              clearFinalTimer();
              push(`data: ${JSON.stringify({ type: "error", message })}\n\n`);
              cleanup(id);
            },
            onClose: () => {
              clearFinalTimer();
              cleanup(id);
            },
          },
        );
        const onAbort = () => cleanup(id);
        streams.set(id, {
          id,
          session,
          sessionId: interview.sessionId,
          createdAt: Date.now(),
          push,
          closeSse,
          removeAbort: () => request.signal.removeEventListener("abort", onAbort),
          endRequested: false,
          queued: new Map(),
          drainInFlight: null,
        });
        // An already-aborted signal never fires the listener, so close the
        // bridge explicitly instead of leaving it to occupy a stream slot.
        if (request.signal.aborted) {
          cleanup(id);
          return;
        }
        request.signal.addEventListener("abort", onAbort, { once: true });
      },
      cancel() {
        const entry = streams.get(id);
        if (!entry) return;
        // A mic-off closes SSE before DELETE. Keep the provider session for a
        // bounded grace period so that DELETE can finalize the last utterance.
        clearCloseTimer(entry);
        entry.closeTimer = setTimeout(() => cleanup(id), CLIENT_CLOSE_GRACE_MS);
      },
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/asr/stream">,
): Promise<Response> {
  // Fix the arrival rank synchronously, before the token lookup and body
  // read. The relay URL carries the stream id, so the ordering key is known
  // before the body read: a stalled body cannot let a later window on the
  // same stream overtake this one, while unrelated streams stay independent.
  const sequence = ++arrivalCounter;
  const urlStreamId = new URL(request.url).searchParams.get("streamId");
  const streamKey = urlStreamId && z.uuid().safeParse(urlStreamId).success ? urlStreamId : null;
  arrivalOrder.open(sequence, streamKey);
  let streamSlot: ReturnType<typeof arrivalOrder.reserve> | null = null;
  let streamId = streamKey ?? "";
  try {
    // Reserve the per-stream slot before the body read (and before the
    // possibly slow lookup), so rank — not parsing or lookup latency —
    // decides PCM order. The slot waits only for earlier ranks on this stream.
    if (streamKey) streamSlot = arrivalOrder.reserve(streamKey, sequence);

    const parsed = audioPostSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      arrivalOrder.abandon(sequence);
      return jsonError(400, "invalid_input", "Invalid stream or audio payload.");
    }
    if (streamKey) {
      // A body id is allowed only as a redundant, matching assertion.
      if (parsed.data.streamId && parsed.data.streamId !== streamKey) {
        return jsonError(400, "invalid_input", "Stream id does not match the relay URL.");
      }
    } else if (!parsed.data.streamId) {
      // Legacy fallback: without a URL key the body is the only source of the
      // stream id, so ordering can only be reserved after parsing.
      return jsonError(400, "invalid_input", "Invalid stream or audio payload.");
    } else {
      streamId = parsed.data.streamId;
      streamSlot = arrivalOrder.reserve(streamId, sequence);
    }
    if (streamSlot) await streamSlot.previous;

    const { token } = await ctx.params;
    const interview = await resolveToken(token);
    if (!interview) return jsonError(404, "invitation_not_found", "This interview link is not available.");
    const entry = streams.get(streamId);
    if (!entry || entry.sessionId !== interview.sessionId) {
      return jsonError(404, "invitation_not_found", "This interview link is not available.");
    }
    if (!entry.session.ready || entry.session.closed) {
      return jsonError(409, "stream_not_ready", "Live transcription is not ready.");
    }
    // Once DELETE has begun finalizing, the end frame may already be queued;
    // admitting more PCM after it would send audio out of order.
    if (entry.endRequested) {
      return jsonError(409, "stream_finalizing", "The live transcription is being finalized.");
    }
    entry.queued.set(sequence, parsed.data.audioBase64);
    await drain(entry);
    return Response.json({ ok: true });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  } finally {
    // Rejected or failed requests still advance their stream's chain in rank
    // order, so a rejected window cannot let a later one overtake it.
    if (streamSlot) await streamSlot.release();
    else arrivalOrder.abandon(sequence);
  }
}

export async function DELETE(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/asr/stream">,
): Promise<Response> {
  // Take a rank after every POST that has entered so far. The slot waits for
  // earlier ranks on this stream — including a legacy POST still parsing its
  // body (includeUnknown) — so its PCM is drained before the end frame rather
  // than being rejected as stream_finalizing and lost. Post-URL clients key
  // at entry, so an unrelated stalled read never blocks this finalization.
  const rank = ++arrivalCounter;
  const url = new URL(request.url);
  const streamId = url.searchParams.get("streamId") ?? "";
  // Key the rank at entry as well: while the token is looked up this DELETE
  // must not appear as an unknown earlier rank to a later POST, and its
  // inclusive wait must cover only earlier requests on this same stream.
  arrivalOrder.open(rank, streamId || null);
  let slot: ReturnType<typeof arrivalOrder.reserve> | null = null;
  try {
    const { token } = await ctx.params;
    const interview = await resolveToken(token);
    if (!interview) return jsonError(404, "invitation_not_found", "This interview link is not available.");
    const entry = streams.get(streamId);
    if (!entry || entry.sessionId !== interview.sessionId) {
      return jsonError(404, "invitation_not_found", "This interview link is not available.");
    }
    slot = arrivalOrder.reserve(streamId, rank, true);
    await slot.previous;

    // Teardown (abort, provider close or expiry) may have removed or closed
    // the bridge while we waited. Do not send an end frame into a dead session.
    if (streams.get(streamId) !== entry || entry.session.closed) {
      return jsonError(
        409,
        "stream_unavailable",
        "The live transcription stream is no longer available.",
      );
    }

    // Mark finalizing only after earlier POSTs on this stream have drained, so
    // a concurrent POST cannot admit new PCM after the end frame. The provider
    // flushes its final transcript while the SSE stays open; only the timer
    // closes the bridge, bounding a provider that never reports completion.
    entry.endRequested = true;
    await drain(entry);
    if (streams.get(streamId) !== entry || entry.session.closed) {
      return jsonError(
        409,
        "stream_unavailable",
        "The live transcription stream is no longer available.",
      );
    }
    entry.session.endAudioStream();
    clearCloseTimer(entry);
    entry.closeTimer = setTimeout(() => cleanup(entry.id), FINALIZE_TIMEOUT_MS);
    return Response.json({ ok: true });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  } finally {
    if (slot) await slot.release();
    else arrivalOrder.abandon(rank);
  }
}
