import { jsonError } from "@/lib/api/respond";
import {
  isLiveTranscribeRoute,
  openLiveTranscription,
  type LiveTranscriptionSession,
} from "@/lib/ai/live-transcribe";
import { db } from "@/lib/db";
import { getDecisionsApiKey } from "@/lib/interview/decisions-env";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { createStreamOrder } from "@/lib/interview/stream-order";
import { DECISION_TIMEOUT_MS, decideTurnCompletion } from "@/lib/interview/turn-decision";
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
/** One finalized provider segment and the PCM it was spoken over. */
interface AnswerSegment {
  text: string;
  audio: Buffer[];
}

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
  /** Bound for the deferred teardown `closeTimer` is rechecking toward. */
  cleanupDeadline?: number;
  endRequested: boolean;
  /** PCM windows keyed by server arrival order, drained ascending. */
  queued: Map<number, string>;
  drainInFlight: Promise<void> | null;
  /** Latest cumulative provider text for the current segment. */
  segmentTranscript: string;
  /** PCM captured since the last provider boundary (the active segment). */
  segmentAudio: Buffer[];
  /**
   * PCM frozen at the latest provider final. Any window that arrives after
   * that signal belongs to the next segment, not to the one being settled.
   */
  finalizingAudio: Buffer[] | null;
  /** Provider segments forming the answer the current decision is judging. */
  turnSegments: AnswerSegment[];
  /** Finalized segments that arrived while a decision was still running. */
  pendingSegments: AnswerSegment[];
  /** Retained PCM bytes across every segment buffer, bounded to 8 s. */
  audioBytes: number;
  /** Increments when a segment joins the answer, so stale results are dropped. */
  revision: number;
  decisionInFlight: boolean;
  decisionPending: boolean;
  turnDecisionEnabled: boolean;
  decisionApiKey: string;
  /** Short settle window for a final transcript that follows turnComplete. */
  finalTimer?: ReturnType<typeof setTimeout>;
}

const streams = new Map<string, StreamSession>();
// PR #14's shared ASR_STREAM_MAX_AGE_MS is the single source of truth for the
// stream age ceiling (same value as a local constant, no duplicate literal).
/** Per-process bound; a stale stream may overlap one reconnect. */
const MAX_STREAMS_PER_INTERVIEW = 2;
const FINALIZE_TIMEOUT_MS = 2000;
const CLIENT_CLOSE_GRACE_MS = 5000;
/** How often a deferred teardown rechecks for an in-flight final/decision. */
const CLEANUP_RECHECK_MS = 100;
const MAX_AUDIO_BASE64_CHARS = 128 * 1024;
/** 8 s of 16 kHz mono 16-bit PCM (32,000 bytes/s). */
const MAX_TURN_PCM_BYTES = 8 * 16_000 * 2;
const TURN_DECISION_MIME_TYPE = "audio/l16";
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

function clearFinalTimer(entry: StreamSession) {
  if (entry.finalTimer) {
    clearTimeout(entry.finalTimer);
    entry.finalTimer = undefined;
  }
}

/** Drop every segment buffer held for this bridge. */
function clearTurnBuffer(entry: StreamSession) {
  entry.segmentTranscript = "";
  entry.segmentAudio = [];
  entry.finalizingAudio = null;
  entry.turnSegments = [];
  entry.pendingSegments = [];
  entry.audioBytes = 0;
}

/** Combined text of a segment list, in capture order. */
function segmentsText(segments: readonly AnswerSegment[]): string {
  return segments.map((segment) => segment.text).reduce(combineTranscript, "");
}

/**
 * The text the candidate has spoken since the last commit: the answer being
 * judged plus any finalized segments waiting behind its decision. Used for
 * live captions only; decisions never merge a pending segment early.
 */
function captionText(entry: StreamSession): string {
  return combineTranscript(segmentsText(entry.turnSegments), segmentsText(entry.pendingSegments));
}

/**
 * Release the segments a decision just committed. Their PCM references are the
 * only copies, so subtracting exactly those chunks keeps the memory bound and
 * cannot discard a later segment's audio.
 */
function commitSegments(entry: StreamSession, segments: readonly AnswerSegment[]) {
  const committed = new Set(segments);
  for (const segment of segments) {
    for (const chunk of segment.audio) entry.audioBytes -= chunk.length;
  }
  entry.audioBytes = Math.max(0, entry.audioBytes);
  entry.turnSegments = entry.turnSegments.filter((segment) => !committed.has(segment));
}

/** Keep the retained PCM bounded to the most recent 8 s, oldest segment first. */
function trimAudio(entry: StreamSession) {
  while (entry.audioBytes > MAX_TURN_PCM_BYTES) {
    const oldest =
      entry.turnSegments.find((segment) => segment.audio.length > 0) ??
      entry.pendingSegments.find((segment) => segment.audio.length > 0);
    if (oldest) {
      entry.audioBytes -= oldest.audio.shift()!.length;
      continue;
    }
    if (entry.finalizingAudio && entry.finalizingAudio.length > 0) {
      entry.audioBytes -= entry.finalizingAudio.shift()!.length;
      continue;
    }
    if (entry.segmentAudio.length > 0) {
      entry.audioBytes -= entry.segmentAudio.shift()!.length;
      continue;
    }
    break;
  }
}

/** Append one relayed PCM window to the active provider segment. */
function appendPcm(entry: StreamSession, base64: string) {
  const chunk = Buffer.from(base64, "base64");
  entry.segmentAudio.push(chunk);
  entry.audioBytes += chunk.length;
  trimAudio(entry);
}

/**
 * Commit the trailing finalized answer at final teardown. A semantic gate that
 * judged the last provider final incomplete leaves its text in `turnSegments`;
 * closing the SSE without a transcript would drop that answer, because the
 * client only submits `transcript` events. At close there is no later decision
 * to separate pending segments, so all uncommitted finalized segments are sent
 * as one final turn. The client keeps the SSE open through mic-off finalize, so
 * this event still reaches it.
 */
function flushFinalAnswer(entry: StreamSession) {
  const text = combineTranscript(segmentsText(entry.turnSegments), segmentsText(entry.pendingSegments));
  if (text.trim()) emitTranscript(entry, text);
}

/**
 * Combine a new provider segment with the answer accumulated so far. A
 * cumulative chunk that already includes the prefix replaces it; a fresh
 * segment is appended. This is what makes resumed speech one answer.
 */
function combineTranscript(previous: string, next: string): string {
  const before = previous.trim();
  const incoming = next.trim();
  if (!before) return incoming;
  if (!incoming) return before;
  if (incoming === before || incoming.startsWith(`${before} `)) return incoming;
  return `${before} ${incoming}`;
}

function emitTranscript(entry: StreamSession, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  entry.push(`data: ${JSON.stringify({ type: "transcript", text: trimmed })}\n\n`);
}

/**
 * A provider final is only a candidate boundary. The semantic gate decides
 * whether the candidate actually finished. A later final that settles while an
 * earlier decision is still running is queued untouched: merging it early would
 * invalidate the earlier result and evaluate two answers as one.
 */
function handleProviderFinal(entry: StreamSession): void {
  const text = entry.segmentTranscript.trim();
  entry.segmentTranscript = "";
  // The audio frozen at the provider final is this segment's only PCM. Windows
  // relayed after the signal stay in `segmentAudio` for the next segment.
  let audio: Buffer[];
  if (entry.finalizingAudio) {
    audio = entry.finalizingAudio;
    entry.finalizingAudio = null;
  } else {
    audio = entry.segmentAudio;
    entry.segmentAudio = [];
  }
  if (!text) {
    // An empty final does not advance the answer; keep its PCM with the next
    // active segment so it is not silently discarded.
    entry.segmentAudio = [...audio, ...entry.segmentAudio];
    return;
  }
  if (entry.decisionInFlight) {
    entry.pendingSegments.push({ text, audio });
    entry.decisionPending = true;
    return;
  }
  entry.turnSegments.push({ text, audio });
  entry.revision += 1;
  void maybeFinishTurn(entry);
}

/** Promote the next queued provider segment into a fresh answer. */
function startPendingAnswer(entry: StreamSession): boolean {
  const next = entry.pendingSegments.shift();
  if (!next) return false;
  entry.turnSegments.push(next);
  entry.revision += 1;
  return true;
}

async function maybeFinishTurn(entry: StreamSession): Promise<void> {
  if (streams.get(entry.id) !== entry) return;
  if (entry.decisionInFlight) {
    entry.decisionPending = true;
    return;
  }
  if (entry.turnSegments.length === 0) return;
  const text = segmentsText(entry.turnSegments);
  if (!text.trim()) return;

  const audio = entry.turnSegments.flatMap((segment) => segment.audio);
  const audioBytes = audio.reduce((total, chunk) => total + chunk.length, 0);

  // No semantic gate: keep the provider boundary as the documented fallback.
  if (!entry.turnDecisionEnabled || audioBytes === 0) {
    emitTranscript(entry, text);
    commitSegments(entry, entry.turnSegments.slice());
    if (startPendingAnswer(entry)) void maybeFinishTurn(entry);
    return;
  }

  entry.decisionInFlight = true;
  const revision = entry.revision;
  const decided = entry.turnSegments.slice();
  try {
    const decision = await decideTurnCompletion({
      apiKey: entry.decisionApiKey,
      pcmBase64: Buffer.concat(audio).toString("base64"),
      mimeType: TURN_DECISION_MIME_TYPE,
      transcript: text,
    });
    // Teardown may have removed the stream while the decision was in flight.
    if (streams.get(entry.id) !== entry) return;
    // A segment joined this answer while the decision ran: its own result must
    // be recomputed from the combined answer, never committed partially.
    if (entry.revision !== revision) return;
    if (!decision || decision.complete) {
      emitTranscript(entry, text);
      commitSegments(entry, decided);
      // A later final that settled during this decision is a separate answer.
      if (startPendingAnswer(entry)) entry.decisionPending = true;
      return;
    }
    // Still in progress: show the answer and keep listening.
    entry.push(
      `data: ${JSON.stringify({ type: "partial", text: segmentsText(entry.turnSegments) })}\n\n`,
    );
    // A later final already settled: combine it into this still-open answer,
    // then let the semantic gate judge the combined text and audio.
    if (startPendingAnswer(entry)) entry.decisionPending = true;
  } finally {
    entry.decisionInFlight = false;
    if (entry.decisionPending) {
      entry.decisionPending = false;
      void maybeFinishTurn(entry);
    }
  }
}

/** Server-side consent lookup for the semantic gate; failure keeps the fallback. */
async function hasAudioProcessingConsent(userId: string): Promise<boolean> {
  try {
    const account = await db.userAccount.findUnique({
      where: { userId },
      select: { audioProcessingConsentAt: true },
    });
    return Boolean(account?.audioProcessingConsentAt);
  } catch {
    return false;
  }
}

/** One idempotent teardown path for every exit (close, error, cancel, abort, expiry). */
function cleanup(id: string) {
  const entry = streams.get(id);
  if (!entry) return;
  streams.delete(id);
  clearCloseTimer(entry);
  clearFinalTimer(entry);
  // Finalization is server-owned: any finalized text that no decision has
  // committed yet is published as a last transcript before the SSE closes.
  flushFinalAnswer(entry);
  clearTurnBuffer(entry);
  entry.decisionInFlight = false;
  entry.decisionPending = false;
  entry.removeAbort();
  entry.session.close();
  // Stop EventSource from silently opening a replacement bridge after a
  // terminal close; an hour is effectively "never" for the browser client.
  entry.push("retry: 3600000\n\n");
  entry.closeSse();
}

/**
 * Schedule the bounded teardown of a bridge. A provider final or its semantic
 * decision may still be settling when DELETE's timer (or the client-close
 * grace) expires; tearing down now would clear the answer before it is
 * committed. Defer while that work is in flight, but never beyond the
 * decision's own deadline so a stuck provider cannot hold the bridge open.
 */
function scheduleCleanup(entry: StreamSession, delayMs: number) {
  clearCloseTimer(entry);
  const deadline = Date.now() + delayMs + DECISION_TIMEOUT_MS;
  entry.cleanupDeadline = deadline;
  const attempt = () => {
    entry.closeTimer = undefined;
    if ((entry.decisionInFlight || entry.finalTimer) && Date.now() < deadline) {
      entry.closeTimer = setTimeout(attempt, CLEANUP_RECHECK_MS);
      return;
    }
    cleanup(entry.id);
  };
  entry.closeTimer = setTimeout(attempt, delayMs);
}

/**
 * True while a cleanly closed bridge is still finishing bounded final work.
 * `reap()` must leave it alone so a contemporaneous GET cannot clear the entry
 * before its deferred decision publishes the answer.
 */
function isFinalizing(entry: StreamSession, now: number): boolean {
  return (
    entry.closeTimer !== undefined &&
    (entry.decisionInFlight || entry.finalTimer !== undefined) &&
    now < (entry.cleanupDeadline ?? 0)
  );
}

function reap() {
  const now = Date.now();
  for (const [id, entry] of streams) {
    if (now - entry.createdAt > ASR_STREAM_MAX_AGE_MS) {
      cleanup(id);
      continue;
    }
    if (entry.session.closed && !isFinalizing(entry, now)) cleanup(id);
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
    // The semantic gate uses the admin-configured Decisions key, never the
    // candidate's ASR credential. No key or no audio consent keeps the
    // provider-boundary fallback.
    const decisionsApiKey = getDecisionsApiKey();
    const turnDecisionEnabled =
      Boolean(decisionsApiKey) && (await hasAudioProcessingConsent(interview.userId));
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
        let entry: StreamSession | null = null;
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
            onPartial: (text) => {
              if (!entry) return;
              // Interim hypotheses are cumulative for the current segment.
              // Show them with the already-accumulated answer.
              entry.push(
                `data: ${JSON.stringify({ type: "partial", text: combineTranscript(captionText(entry), text) })}\n\n`,
              );
            },
            // Cumulative chunks are a live caption only. The semantic gate
            // decides whether the candidate actually finished; only then is a
            // single transcript emitted for the browser to persist.
            onTranscript: (text) => {
              if (!entry) return;
              entry.segmentTranscript = text;
              entry.push(
                `data: ${JSON.stringify({ type: "partial", text: combineTranscript(captionText(entry), text) })}\n\n`,
              );
            },
            onFinal: () => {
              if (!entry) return;
              const current = entry;
              // Freeze this segment's PCM at the provider boundary. Windows
              // relayed during the settle window belong to the next segment
              // and must not join this segment's decision.
              if (current.finalizingAudio) current.finalizingAudio.push(...current.segmentAudio);
              else current.finalizingAudio = current.segmentAudio;
              current.segmentAudio = [];
              if (current.finalTimer) clearTimeout(current.finalTimer);
              // A final transcript can arrive just after turnComplete; wait
              // briefly before asking the semantic gate about the answer.
              current.finalTimer = setTimeout(() => {
                current.finalTimer = undefined;
                if (streams.get(current.id) === current) handleProviderFinal(current);
              }, 100);
            },
            // `turnComplete` is not a teardown signal: the provider can emit it
            // before the last transcript segment is delivered. Keep the bridge
            // open for the final transcript; DELETE's bounded timeout is the
            // fallback that closes the session and SSE.
            onError: (message) => {
              if (entry) {
                clearFinalTimer(entry);
                clearTurnBuffer(entry);
                entry.decisionInFlight = false;
                entry.decisionPending = false;
              }
              push(`data: ${JSON.stringify({ type: "error", message })}\n\n`);
              cleanup(id);
            },
            onClose: () => {
              if (!entry) {
                cleanup(id);
                return;
              }
              // A clean provider close can follow the final transcript by a
              // few milliseconds. Let that final (and its bounded decision)
              // settle before teardown commits it.
              if (entry.finalTimer || entry.decisionInFlight) {
                scheduleCleanup(entry, 0);
                return;
              }
              // No pending work: cleanup publishes any finalized segment that
              // an incomplete decision left open, then closes the bridge.
              cleanup(id);
            },
          },
        );
        const onAbort = () => cleanup(id);
        entry = {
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
          segmentTranscript: "",
          segmentAudio: [],
          finalizingAudio: null,
          turnSegments: [],
          pendingSegments: [],
          audioBytes: 0,
          revision: 0,
          decisionInFlight: false,
          decisionPending: false,
          turnDecisionEnabled,
          decisionApiKey: decisionsApiKey ?? "",
        };
        streams.set(id, entry);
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
        scheduleCleanup(entry, CLIENT_CLOSE_GRACE_MS);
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
    if (entry.turnDecisionEnabled) appendPcm(entry, parsed.data.audioBase64);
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
    scheduleCleanup(entry, FINALIZE_TIMEOUT_MS);
    return Response.json({ ok: true });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  } finally {
    if (slot) await slot.release();
    else arrivalOrder.abandon(rank);
  }
}
