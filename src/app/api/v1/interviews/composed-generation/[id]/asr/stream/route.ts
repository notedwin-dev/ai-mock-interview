import { z } from "zod";
import { jsonError } from "@/lib/api/respond";
import {
  isLiveTranscribeRoute,
  openLiveTranscription,
  type LiveTranscriptionSession,
} from "@/lib/ai/live-transcribe";
import { requireApiAccount } from "@/lib/auth/guard";
import { db } from "@/lib/db";
import { reduceCumulativeSnapshot } from "@/lib/interview/cumulative-transcript";
import { getDecisionsApiKey } from "@/lib/interview/decisions-env";
import { assertComposedOwner, GenerationError } from "@/lib/interview/generation";
import { ASR_SETUP_REQUIRED } from "@/lib/interview/labels";
import { createStreamOrder } from "@/lib/interview/stream-order";
import { continuedSpeaking } from "@/lib/interview/pcm-speech";
import { decideTurnCompletion } from "@/lib/interview/turn-decision";
import { resolveForOutboundCall } from "@/lib/providers/config";
import { ASR_STREAM_MAX_AGE_MS } from "@/lib/utils/constants";

/**
 * Owner-scoped SSE bridge for the composed planner's Google live transcription.
 *
 * GET  -> SSE stream of incremental transcripts and final-turn markers.
 * POST -> relay a base64 16 kHz PCM window into that session.
 * DELETE -> signal end of speech and close the session.
 *
 * The browser never holds a provider key; it lives only in this module's
 * session map for the lifetime of one stream. This bridge ALWAYS dials Google:
 * no other provider's credential is ever handed to it (other ASR providers use
 * the batch route instead).
 *
 * A provider `final` is only a *candidate* turn boundary. For a candidate who
 * acknowledged audio processing, a Google Decisions call judges the last
 * spoken window semantically before the browser commits: decisive completion
 * is pushed immediately, an incomplete turn is kept open. The Decisions key is
 * admin-configured platform configuration (never the candidate's ASR key), so
 * candidates do not bear the cost. No consent, no configured Decisions key, an
 * unavailable decision or a rate limit keeps the original timed-grace flow.
 */
interface StreamEntry {
  id: string;
  generationId: string;
  userId: string;
  session: LiveTranscriptionSession;
  createdAt: number;
  push: (value: string) => void;
  closeSse: () => void;
  removeAbort: () => void;
  closeTimer?: ReturnType<typeof setTimeout>;
  endRequested: boolean;
  queued: Map<number, string>;
  drainInFlight: Promise<void> | null;
  /** Server-side consent flag; never taken from the request body or URL. */
  turnDecisionEnabled: boolean;
  /**
   * ADMIN-configured platform key for the turn-decision service, never the
   * candidate's speech-recognition key: the platform bears the cost. Kept only
   * in this server map; never returned to the browser.
   */
  decisionApiKey: string;
  /** Rolling last <=8 s of 16 kHz mono 16-bit PCM, as immutable byte windows. */
  audioChunks: Buffer[];
  audioBytes: number;
  /** Latest delta (new words) for the current provider segment. */
  transcript: string;
  /** Raw SMART final for the current segment; cumulative for the whole socket. */
  segmentCumulative: string;
  /** Raw final seen at the previous provider boundary, used to strip its prefix. */
  providerBaseline: string;
  /** Furthest raw snapshot already seen on this bridge, kept across boundaries so
   * a re-sent older cumulative is recognised as a replay instead of new speech. */
  providerWatermark: string;
  /** Raw final where the current answer began; kept while a turn stays open. */
  answerBaseline: string;
  /** Increments once per provider final so a decisive reply can be bound to
   * the exact utterance the client has armed, never to a later/older one. */
  revision: number;
  decisionInFlight: boolean;
}

const streams = new Map<string, StreamEntry>();
const MAX_STREAMS_PER_GENERATION = 2;
const FINALIZE_TIMEOUT_MS = 2000;
/**
 * A stream that received DELETE is finalizing, not live, but its provider
 * socket stays open until the final audio arrives or `FINALIZE_TIMEOUT_MS`
 * elapses. Counting finalizing streams as live would refuse a legitimate
 * restart, and ignoring them entirely would let a discard/restart loop hold
 * unbounded provider sessions (bound: 2 live + 2 finalizing = 4 per
 * generation).
 */
const MAX_FINALIZING_PER_GENERATION = 2;
/**
 * A discard/restart cycle can arrive while both finalizing sessions are still
 * finishing. Waiting briefly is better than refusing a handshake the server is
 * about to have room for: `FINALIZE_TIMEOUT_MS` is the longest a finalizing
 * session may live, so this budget outlasts cleanup plus one poll interval.
 */
const CAPACITY_WAIT_MS = FINALIZE_TIMEOUT_MS + 500;
const CAPACITY_POLL_MS = 100;
const CLIENT_CLOSE_GRACE_MS = 5000;
const MAX_AUDIO_BASE64_CHARS = 128 * 1024;
/** 8 s of 16 kHz mono 16-bit PCM (32,000 bytes/s). Older windows are dropped. */
const MAX_TURN_PCM_BYTES = 8 * 16_000 * 2;
const TURN_DECISION_MIME_TYPE = "audio/l16";
let arrivalCounter = 0;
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
      return atob(value).length % 2 === 0;
    } catch {
      return false;
    }
  }, "Audio does not contain complete PCM samples.");
const audioPostSchema = z.object({ streamId: z.uuid().optional(), audioBase64: audioBase64Schema });

function sse(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

/**
 * The generation id is available synchronously in the request path, before any
 * auth lookup or body read. Ordering ranks carry it as their scope so a
 * body-only POST that is still parsing cannot block a DELETE for a different
 * generation. Keys are generation-scoped as well, so stream ids never collide
 * across generations in the process-wide order tracker.
 */
function generationScope(url: URL): string | null {
  const parts = url.pathname.split("/");
  const index = parts.indexOf("composed-generation");
  const raw = index >= 0 ? parts[index + 1] : undefined;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function orderKey(scope: string | null, streamId: string): string {
  return scope ? `${scope}:${streamId}` : streamId;
}

function clearCloseTimer(entry: StreamEntry) {
  if (entry.closeTimer) {
    clearTimeout(entry.closeTimer);
    entry.closeTimer = undefined;
  }
}

/** Drop the audio/transcript held for one decision; also called on teardown. */
function clearTurnBuffer(entry: StreamEntry) {
  entry.audioChunks.length = 0;
  entry.audioBytes = 0;
  entry.transcript = "";
  entry.segmentCumulative = "";
  entry.providerBaseline = "";
  entry.providerWatermark = "";
  entry.answerBaseline = "";
}

/** Keep only the last <=8 s of PCM so one stream's memory stays bounded. */
function appendPcm(entry: StreamEntry, base64: string) {
  const chunk = Buffer.from(base64, "base64");
  entry.audioChunks.push(chunk);
  entry.audioBytes += chunk.length;
  while (entry.audioBytes > MAX_TURN_PCM_BYTES && entry.audioChunks.length > 1) {
    entry.audioBytes -= entry.audioChunks.shift()!.length;
  }
}

/**
 * A provider `final` is only a candidate boundary. Ask the semantic gate once
 * (when consent exists), then emit either a decisive completion, an open-turn
 * partial, or the original `final` fallback. Every branch is a single SSE
 * event, so the client can never commit twice.
 */
async function handleFinal(id: string): Promise<void> {
  const entry = streams.get(id);
  if (!entry) return;
  // SMART finals are cumulative for the whole provider socket. The delta is
  // stripped at the previous boundary, while the answer keeps everything since
  // the last *committed* boundary so an open turn can still be judged whole.
  const rawCumulative = entry.segmentCumulative.trim();
  // The reducer strips the committed prefix and rejects provider shapes that
  // would replay an earlier answer (a re-sent older cumulative, a snapshot that
  // appends the committed answer after the new one, a SMART revision inside the
  // committed span). `subtractCommittedText` alone returns the whole snapshot in
  // those cases, which is how two answers ended up in one turn.
  const answerReduction = rawCumulative
    ? reduceCumulativeSnapshot(entry.answerBaseline, "", rawCumulative)
    : null;
  const answerText =
    (answerReduction
      ? answerReduction.kind === "stale"
        ? ""
        : answerReduction.delta
      : ""
    ).trim() || entry.transcript.trim();
  // This final's own new words. It is safe to send as the open-turn partial:
  // the client keeps its own fixed boundary prefix and appends this segment.
  // Never use `answerText` for the partial, because a stale decision may have
  // rewound `answerBaseline` while the client ignored that revision. An empty
  // segment stays empty: it must not resend older answer text as this turn's
  // new words, and the guard below suppresses its partial.
  const segmentReduction = rawCumulative
    ? reduceCumulativeSnapshot(entry.providerBaseline, entry.providerWatermark, rawCumulative)
    : null;
  const segmentText = (
    segmentReduction
      ? segmentReduction.kind === "stale"
        ? ""
        : segmentReduction.delta
      : entry.transcript
  ).trim();
  if (rawCumulative && segmentReduction?.kind !== "stale") {
    // A stale snapshot contributes no new speech. Advancing either cursor to it
    // would move the committed boundary backwards, so the next longer snapshot
    // would replay the words in between as a new answer's prefix.
    entry.providerBaseline = rawCumulative;
    entry.providerWatermark = rawCumulative;
  }
  // Take ownership of the buffer now: PCM arriving during the request belongs
  // to the NEXT turn decision, not to this one.
  const audio = entry.audioChunks;
  const audioBytes = entry.audioBytes;
  entry.audioChunks = [];
  entry.audioBytes = 0;
  entry.transcript = "";
  entry.segmentCumulative = "";
  // The provider boundary is only a CANDIDATE end of turn. Every final gets a
  // fresh revision and is announced BEFORE any guard, so a later final is
  // never discarded just because an earlier decision is still in flight.
  // That event never commits by itself; the client arms its quiet grace with
  // this revision. The semantic gate may follow with a decisive commit for
  // this exact revision or an open-turn partial.
  const revision = ++entry.revision;
  entry.push(sse({ type: "final", revision }));
  const closeAnswer = () => {
    if (rawCumulative && segmentReduction?.kind !== "stale") {
      entry.answerBaseline = rawCumulative;
    }
  };
  // Decide the deferred case FIRST. A final that arrives while an earlier
  // decision is still pending often has no PCM of its own (that final detached
  // the buffer), and closing it here would advance the answer baseline past the
  // newer segment before the open turn is judged. Only the start of another
  // Decisions request is guarded; the plain final above stays emitted.
  if (entry.decisionInFlight) {
    // A newer final is still part of the open answer: its decision is deferred,
    // not closed, so keep the answer baseline for the next semantic gate.
    // Restore its detached PCM so the deferred decision can still hear that
    // segment.
    entry.audioChunks = [...audio, ...entry.audioChunks];
    entry.audioBytes += audioBytes;
    return;
  }
  // No decision is pending: an empty buffer (or no consent) keeps the original
  // timed-grace flow and closes the answer at this provider boundary. Without a
  // gate the boundary is the only evidence there is, so it is decisive.
  if (!entry.turnDecisionEnabled || audio.length === 0) {
    closeAnswer();
    entry.push(sse({ type: "final", decisive: true, revision }));
    return;
  }
  entry.decisionInFlight = true;
  try {
    const decision = await decideTurnCompletion({
      apiKey: entry.decisionApiKey,
      pcmBase64: Buffer.concat(audio).toString("base64"),
      mimeType: TURN_DECISION_MIME_TYPE,
      transcript: answerText || undefined,
    });
    // Teardown may have removed the stream while the provider was answering.
    if (streams.get(id) !== entry) return;
    // A decision for a superseded final is stale. Do not advance the answer
    // baseline or emit a decisive event: the client ignores that revision, and
    // closing here would drop the newer segment from later gate transcripts.
    if (revision !== entry.revision) return;
    // A failed/rate-limited decision keeps the plain `final` above as-is, and
    // still closes the answer: without a gate the boundary is the evidence.
    if (!decision) {
      closeAnswer();
      entry.push(sse({ type: "final", decisive: true, revision }));
      return;
    }
    if (decision.complete) {
      // The gate judges the audio captured before this request. When the
      // candidate carried on talking while it ran, the answer is not finished:
      // closing here would advance the interview mid-sentence, and the rest of
      // the answer would land on the next question. Keep the turn open and let
      // the next boundary judge the whole answer.
      if (continuedSpeaking(entry.audioChunks)) {
        if (segmentText) {
          entry.push(sse({ type: "partial", text: segmentText, revision }));
        }
        return;
      }
      closeAnswer();
      entry.push(sse({ type: "final", decisive: true, revision }));
    } else {
      // Keep the turn open. The client already holds the earlier segments and
      // appends this final's own delta to its fixed boundary prefix. Bind the
      // partial to the final it belongs to so a stale reply cannot commit it.
      if (segmentText) {
        entry.push(sse({ type: "partial", text: segmentText, revision }));
      }
    }
  } finally {
    entry.decisionInFlight = false;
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
    // The gate is an enhancement. An account lookup outage must not silence a
    // candidate: fall back to the existing timed-grace turn completion.
    return false;
  }
}

/** One idempotent teardown path for every exit (close, error, cancel, abort, expiry). */
function cleanup(id: string) {
  const entry = streams.get(id);
  if (!entry) return;
  streams.delete(id);
  clearCloseTimer(entry);
  clearTurnBuffer(entry);
  entry.removeAbort();
  entry.session.close();
  // Stop EventSource from silently opening a replacement bridge after close.
  entry.push("retry: 3600000\n\n");
  entry.closeSse();
}

function reap() {
  const now = Date.now();
  for (const [id, entry] of streams) {
    if (now - entry.createdAt > ASR_STREAM_MAX_AGE_MS || entry.session.closed) cleanup(id);
  }
}

function capacityFor(generationId: string): { live: number; finalizing: number } {
  const entries = [...streams.values()].filter(
    (entry) => entry.generationId === generationId,
  );
  return {
    live: entries.filter((entry) => !entry.endRequested).length,
    finalizing: entries.filter((entry) => entry.endRequested).length,
  };
}

function withinCapacity(counts: { live: number; finalizing: number }): boolean {
  return (
    counts.live < MAX_STREAMS_PER_GENERATION &&
    counts.finalizing < MAX_FINALIZING_PER_GENERATION
  );
}

/**
 * Wait, bounded, for a finalizing provider session to release its slot. The
 * caller still re-checks synchronously before `streams.set`, so a concurrent
 * GET can never slip through on a stale count.
 */
async function waitForCapacity(
  generationId: string,
  request: Request,
  deadline: number,
): Promise<void> {
  for (;;) {
    const counts = capacityFor(generationId);
    if (withinCapacity(counts)) return;
    // Live streams are a real concurrency limit; waiting cannot create a slot.
    if (counts.live >= MAX_STREAMS_PER_GENERATION) return;
    const remaining = deadline - Date.now();
    if (request.signal.aborted || remaining <= 0) return;
    await new Promise((resolve) => setTimeout(resolve, Math.min(CAPACITY_POLL_MS, remaining)));
    reap();
  }
}

/** Relay queued PCM in capture order, even across overlapping POSTs. */
function drain(entry: StreamEntry): Promise<void> {
  if (entry.drainInFlight) return entry.drainInFlight;
  let settle!: () => void;
  let fail!: (error: unknown) => void;
  const run = new Promise<void>((resolve, reject) => {
    settle = () => resolve();
    fail = (error) => reject(error);
  });
  entry.drainInFlight = run;
  try {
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
    entry.drainInFlight = null;
  }
  return run;
}

type OwnerResult =
  | { ok: true; userId: string; id: string }
  | { ok: false; error: Response };

/**
 * Signed-in candidate identity only: one account revalidation, no generation
 * row read. Used by the audio relay, whose stream already recorded the owner
 * when GET verified the generation.
 */
async function caller(ctx: { params: Promise<{ id: string }> }): Promise<OwnerResult> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) {
    return { ok: false, error: jsonError(401, "unauthenticated", "Sign in as a candidate first.") };
  }
  const { id } = await ctx.params;
  return { ok: true, userId: account.account.userId, id };
}

async function owner(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<OwnerResult> {
  const identity = await caller(ctx);
  if (!identity.ok) return identity;
  const { userId, id } = identity;
  try {
    await assertComposedOwner(userId, id);
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return { ok: false, error: jsonError(404, error.code, error.message) };
    }
    return { ok: false, error: jsonError(500, "internal_error", "Something went wrong. Try again.") };
  }
  return { ok: true, userId, id };
}

export async function GET(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/asr/stream">,
): Promise<Response> {
  const auth = await owner(request, ctx);
  if (!auth.ok) return auth.error;
  const { userId, id } = auth;
  try {
    reap();
    let resolved;
    try {
      resolved = await resolveForOutboundCall(userId, "asr");
    } catch {
      return jsonError(409, "voice_not_configured", ASR_SETUP_REQUIRED);
    }
    // The bridge always dials Google. Never hand a custom provider's key to it.
    if (!isLiveTranscribeRoute(resolved)) {
      return jsonError(
        409,
        "streaming_not_supported",
        "The configured speech-recognition provider does not support live transcription.",
      );
    }
    // Finalizing streams do not occupy a live slot, but each one still holds a
    // provider socket, so they are capped separately. A discard/restart loop is
    // admitted only while both budgets are available; when they are not, wait
    // out the cleanup instead of refusing a handshake that is about to fit.
    const capacityDeadline = Date.now() + CAPACITY_WAIT_MS;
    await waitForCapacity(id, request, capacityDeadline);
    if (!withinCapacity(capacityFor(id))) {
      return jsonError(429, "stream_limit", "Too many live transcription streams are open.");
    }
    // Authoritative consent from the signed-in account, never a client flag.
    // The Decisions key is ADMIN-configured platform config, never the
    // candidate's ASR key: the platform bears the cost (2026-11-30 decision).
    // Missing config disables only the gate, not the interview.
    const decisionsApiKey = getDecisionsApiKey();
    const turnDecisionEnabled =
      Boolean(decisionsApiKey) && (await hasAudioProcessingConsent(userId));

    // Recheck after the awaits. Concurrent GETs can all pass the first count
    // before either registers its stream; nothing may await between this check
    // and the synchronous `streams.set` in the ReadableStream `start` below.
    await waitForCapacity(id, request, capacityDeadline);
    if (!withinCapacity(capacityFor(id))) {
      return jsonError(429, "stream_limit", "Too many live transcription streams are open.");
    }

    const streamId = crypto.randomUUID();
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
        const session = openLiveTranscription(
          {
            providerName: resolved.providerName,
            providerType: resolved.providerType,
            baseUrl: resolved.baseUrl,
            modelId: resolved.modelId,
            apiKey: resolved.apiKey,
          },
          {
            // Ready is announced only after the provider's setupComplete, so
            // no PCM window is sent into an unready socket.
            onReady: () => push(sse({ type: "ready", streamId })),
            onPartial: (text) => {
              const live = streams.get(streamId);
              if (live) live.transcript = text;
              push(sse({ type: "partial", text }));
            },
            onTranscript: (text) => {
              const live = streams.get(streamId);
              if (live) live.segmentCumulative = text;
              // Providers may repeat the whole session in a SMART final. Emit
              // only this segment's new tail; the client stitches segments.
              // The reducer also refuses replayed or reordered snapshots, which
              // is what kept an earlier answer inside the next one.
              const reduction = live
                ? reduceCumulativeSnapshot(live.providerBaseline, live.providerWatermark, text)
                : null;
              if (live && !reduction) {
                // No bridge state (teardown raced this frame): keep the raw text.
                live.transcript = text;
                push(sse({ type: "transcript", text }));
                return;
              }
              if (!live || !reduction || reduction.kind === "stale") return;
              const delta = reduction.delta;
              if (!delta.trim()) return;
              live.transcript = delta.trim();
              live.providerWatermark = text;
              push(sse({ type: "transcript", text: delta }));
            },
            // turnComplete is a final-turn signal, not a teardown signal: the
            // provider may still deliver its last transcript segment. DELETE's
            // bounded timeout is the fallback that closes the session. The
            // semantic gate decides whether this boundary is really decisive.
            onFinal: () => {
              void handleFinal(streamId);
            },
            onError: (message) => {
              push(sse({ type: "error", message }));
              cleanup(streamId);
            },
            onClose: () => cleanup(streamId),
          },
        );
        // The browser closes EventSource before it can send DELETE on mic-off.
        // Abort therefore starts the same grace window as `cancel()` so the
        // final utterance can still be finalised instead of being torn down
        // immediately.
        const onAbort = () => {
          const entry = streams.get(streamId);
          if (!entry) return;
          clearCloseTimer(entry);
          entry.closeTimer = setTimeout(() => cleanup(streamId), CLIENT_CLOSE_GRACE_MS);
        };
        streams.set(streamId, {
          id: streamId,
          generationId: id,
          userId,
          session,
          createdAt: Date.now(),
          push,
          closeSse,
          removeAbort: () => request.signal.removeEventListener("abort", onAbort),
          endRequested: false,
          queued: new Map(),
          drainInFlight: null,
          turnDecisionEnabled,
          decisionApiKey: decisionsApiKey ?? "",
          audioChunks: [],
          audioBytes: 0,
          transcript: "",
          segmentCumulative: "",
          providerBaseline: "",
          providerWatermark: "",
          answerBaseline: "",
          revision: 0,
          decisionInFlight: false,
        });
        // An already-aborted signal never fires the listener; close explicitly.
        if (request.signal.aborted) {
          cleanup(streamId);
          return;
        }
        request.signal.addEventListener("abort", onAbort, { once: true });
      },
      cancel() {
        const entry = streams.get(streamId);
        if (!entry) return;
        // Mic-off closes SSE before DELETE; keep the session briefly so the
        // last utterance can still be finalised.
        clearCloseTimer(entry);
        entry.closeTimer = setTimeout(() => cleanup(streamId), CLIENT_CLOSE_GRACE_MS);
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
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/asr/stream">,
): Promise<Response> {
  // Fix the arrival rank at entry, before the body read, so a slow parse cannot
  // let a later window overtake this one on the same stream. The generation
  // scope and any URL stream id are both known synchronously from the path.
  const sequence = ++arrivalCounter;
  const url = new URL(request.url);
  const candidateStreamId = url.searchParams.get("streamId");
  const urlStreamId =
    candidateStreamId && z.uuid().safeParse(candidateStreamId).success ? candidateStreamId : null;
  const scope = generationScope(url);
  const streamKey = urlStreamId ? orderKey(scope, urlStreamId) : null;
  arrivalOrder.open(sequence, streamKey, scope);
  let streamSlot: ReturnType<typeof arrivalOrder.reserve> | null = null;
  let streamId = urlStreamId ?? "";
  try {
    // Auth is awaited inside the protected region: a rejected DB lookup must
    // still abandon this rank in `finally` rather than stranding every later
    // slot on this generation (and any DELETE waiting on it). Identity only:
    // the generation row is not re-read on the audio path (see below).
    const auth = await caller(ctx);
    if (!auth.ok) return auth.error;
    // A body-only POST that entered earlier on this generation is still
    // unkeyed while its body parses. Include those ranks so a later URL-keyed
    // POST cannot relay its audio ahead of an earlier upload on the same
    // stream; the generation scope keeps unrelated generations unaffected.
    if (streamKey) streamSlot = arrivalOrder.reserve(streamKey, sequence, true, scope);
    const parsed = audioPostSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(400, "invalid_input", "Invalid stream or audio payload.");
    }
    if (streamKey) {
      if (parsed.data.streamId && parsed.data.streamId !== urlStreamId) {
        return jsonError(400, "invalid_input", "Stream id does not match the relay URL.");
      }
    } else if (!parsed.data.streamId) {
      return jsonError(400, "invalid_input", "Invalid stream or audio payload.");
    } else {
      streamId = parsed.data.streamId;
      streamSlot = arrivalOrder.reserve(orderKey(scope, streamId), sequence, false, scope);
    }
    if (streamSlot) await streamSlot.previous;

    // The bridge was opened by GET, which already read the generation row and
    // verified its owner. Re-reading that row on every 256 ms audio window cost
    // a database round trip per window and put the relay behind real time, so
    // the live stream is the authority while it lives: the caller must still be
    // the signed-in candidate the stream was opened for.
    const entry = streams.get(streamId);
    if (!entry || entry.generationId !== auth.id || entry.userId !== auth.userId) {
      return jsonError(404, "generation_not_found", "This voice session no longer exists.");
    }
    if (!entry.session.ready || entry.session.closed) {
      return jsonError(409, "stream_not_ready", "Live transcription is not ready.");
    }
    if (entry.endRequested) {
      return jsonError(409, "stream_finalizing", "The live transcription is being finalized.");
    }
    // Only consented streams retain audio for the decision; everyone else pays
    // no buffering cost and keeps the original timed-grace behaviour.
    if (entry.turnDecisionEnabled) appendPcm(entry, parsed.data.audioBase64);
    entry.queued.set(sequence, parsed.data.audioBase64);
    await drain(entry);
    return Response.json({ ok: true });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  } finally {
    if (streamSlot) await streamSlot.release();
    else arrivalOrder.abandon(sequence);
  }
}

export async function DELETE(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/asr/stream">,
): Promise<Response> {
  const rank = ++arrivalCounter;
  const url = new URL(request.url);
  const streamId = url.searchParams.get("streamId") ?? "";
  const scope = generationScope(url);
  const streamKey = orderKey(scope, streamId);
  arrivalOrder.open(rank, streamId ? streamKey : null, scope);
  let slot: ReturnType<typeof arrivalOrder.reserve> | null = null;
  try {
    // Keep the auth lookup inside the protected region so a rejection (or a
    // failed DB lookup) always abandons this rank in `finally`.
    const auth = await owner(request, ctx);
    if (!auth.ok) return auth.error;
    const entry = streams.get(streamId);
    if (!entry || entry.generationId !== auth.id || entry.userId !== auth.userId) {
      return jsonError(404, "generation_not_found", "This voice session no longer exists.");
    }
    slot = arrivalOrder.reserve(streamKey, rank, true, scope);
    await slot.previous;
    if (streams.get(streamId) !== entry || entry.session.closed) {
      return jsonError(409, "stream_unavailable", "The live transcription is no longer available.");
    }
    entry.endRequested = true;
    await drain(entry);
    if (streams.get(streamId) !== entry || entry.session.closed) {
      return jsonError(409, "stream_unavailable", "The live transcription is no longer available.");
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
