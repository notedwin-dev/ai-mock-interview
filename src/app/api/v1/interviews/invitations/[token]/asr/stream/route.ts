import { jsonError } from "@/lib/api/respond";
import {
  isLiveTranscribeRoute,
  openLiveTranscription,
  type LiveTranscriptionSession,
} from "@/lib/ai/live-transcribe";
import { db } from "@/lib/db";
import { getDecisionsApiKey } from "@/lib/interview/decisions-env";
import { hashInvitationToken } from "@/lib/interview/invitation-token";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { createStreamOrder } from "@/lib/interview/stream-order";
import { subtractCommittedText } from "@/lib/interview/cumulative-transcript";
import {
  DECISION_TIMEOUT_MS,
  decideBargeIn,
  decideTurnCompletion,
} from "@/lib/interview/turn-decision";
import { resolveForOutboundCall, runtimeModeForSession } from "@/lib/providers/config";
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
  /**
   * Hash of the invitation token that opened this bridge. Every audio window
   * re-checks it against the URL instead of re-reading the interview row: a
   * database round trip per 256 ms window pushed the relay behind real time.
   */
  tokenHash: string;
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
  /**
   * Raw SMART final for the current segment and the raw final already seen
   * earlier in this provider session. SMART is cumulative across the whole
   * socket, so a new final is reduced to its tail before it becomes an answer.
   */
  segmentCumulative: string;
  providerBaseline: string;
  /**
   * Furthest provider cumulative snapshot accepted for this bridge. It is kept
   * across provider boundaries (unlike `providerBaseline`, which only moves at
   * a boundary) so a stale or rolled-back snapshot cannot rewind the cursor and
   * replay answers that were already committed.
   */
  providerWatermark: string;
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
  /** True while the interviewer's TTS is playing, set by the soft PUT control. */
  agentSpeaking: boolean;
  /**
   * Highest speaking sequence accepted for this stream, or -1 before the first
   * sequenced report. A PUT that arrives after a newer one is ignored so a
   * request the client abandoned on timeout cannot overwrite current state.
   */
  lastSpeakingSequence: number;
  /** An early barge-in classification is currently running. */
  bargeDecisionInFlight: boolean;
  /** Pending 450 ms / 1200 ms early barge-in timer. */
  bargeDecisionTimer?: ReturnType<typeof setTimeout>;
  /** No more early decisions for this speech segment (yield emitted or retries spent). */
  bargeDecisionDone: boolean;
  /** Decisions API calls made for the current segment (hard cap of two). */
  bargeDecisionCalls: number;
  /** Latest partial transcript the early decision should classify. */
  bargeDecisionText: string;
  /** Transcript used by the most recent completed early decision. */
  bargeDecisionAttemptedText: string;
  /** Increments when a segment ends, so a stale early result cannot yield. */
  bargeDecisionGeneration: number;
  /**
   * Provider failure message held until finalized segments are flushed, so the
   * client receives the transcript before the terminal error that closes it.
   */
  terminalError?: string;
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
/** Wait this long after the first partial before classifying an interruption. */
const BARGE_DECISION_DELAY_MS = 450;
/** One retry is allowed if the partial grew and the first call did not yield. */
const BARGE_DECISION_RETRY_MS = 1200;
/** Do not classify less than this much PCM (~300 ms at 32,000 bytes/s). */
const BARGE_MIN_PCM_BYTES = 300 * 32;
/** Only the last 2 s of speech matters to an early barge-in decision. */
const BARGE_WINDOW_PCM_BYTES = 2 * 16_000 * 2;
/** Hard cap on Decisions API calls per speech segment. */
const BARGE_MAX_CALLS = 2;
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

// Soft control from the custom client: the interviewer's TTS just started or
// stopped, so early barge-in classification is only relevant while it plays.
// `sequence` is optional for legacy clients; when present, the server keeps the
// highest accepted value per stream and ignores older arrivals.
const speakingSchema = z.object({
  streamId: z.uuid(),
  speaking: z.boolean(),
  sequence: z.number().int().nonnegative().optional(),
});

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

function clearBargeTimer(entry: StreamSession) {
  if (entry.bargeDecisionTimer) {
    clearTimeout(entry.bargeDecisionTimer);
    entry.bargeDecisionTimer = undefined;
  }
}

/**
 * Begin a new speech segment for the early barge-in classifier. Any pending
 * timer is cleared and an in-flight result for the previous segment is fenced
 * off by the generation counter, so it can never emit a late yield.
 */
function resetBargeDecision(entry: StreamSession) {
  clearBargeTimer(entry);
  entry.bargeDecisionInFlight = false;
  entry.bargeDecisionDone = false;
  entry.bargeDecisionCalls = 0;
  entry.bargeDecisionText = "";
  entry.bargeDecisionAttemptedText = "";
  entry.bargeDecisionGeneration += 1;
}

/** Drop every segment buffer held for this bridge. */
function clearTurnBuffer(entry: StreamSession) {
  entry.segmentTranscript = "";
  entry.segmentCumulative = "";
  entry.segmentAudio = [];
  entry.finalizingAudio = null;
  entry.turnSegments = [];
  entry.pendingSegments = [];
  entry.audioBytes = 0;
  resetBargeDecision(entry);
}

/**
 * A provider failure discards input that never reached a final boundary, but
 * keeps settled segments so cleanup can still publish the candidate's finalized
 * answer. The pending decision's snapshot does not depend on these buffers.
 */
function discardUnsettledInput(entry: StreamSession) {
  for (const chunk of entry.segmentAudio) entry.audioBytes -= chunk.length;
  if (entry.finalizingAudio) {
    for (const chunk of entry.finalizingAudio) entry.audioBytes -= chunk.length;
  }
  entry.segmentTranscript = "";
  entry.segmentCumulative = "";
  entry.segmentAudio = [];
  entry.finalizingAudio = null;
  entry.audioBytes = Math.max(0, entry.audioBytes);
  resetBargeDecision(entry);
}

/** Combined text of a segment list, in capture order. */
function segmentsText(segments: readonly AnswerSegment[]): string {
  return segments.map((segment) => segment.text).reduce(appendTranscript, "");
}

/**
 * The text the candidate has spoken since the last commit: the answer being
 * judged plus any finalized segments waiting behind its decision. Used for
 * live captions only; decisions never merge a pending segment early.
 */
function captionText(entry: StreamSession): string {
  return appendTranscript(segmentsText(entry.turnSegments), segmentsText(entry.pendingSegments));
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
  // Barge-in wants the earliest usable window, not the first timer tick: once
  // ~300 ms exists it can replace the pending 450 ms wait.
  triggerBargeDecisionIfReady(entry);
}

/** PCM buffered for the active provider segment only (not the whole answer). */
function segmentAudioBytes(entry: StreamSession): number {
  return entry.segmentAudio.reduce((total, chunk) => total + chunk.length, 0);
}

/** The last `maxBytes` of the active segment, in capture order. */
function recentAudioBase64(entry: StreamSession, maxBytes: number): string {
  const chunks: Buffer[] = [];
  let remaining = maxBytes;
  for (let index = entry.segmentAudio.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const chunk = entry.segmentAudio[index];
    if (chunk.length <= remaining) {
      chunks.unshift(chunk);
      remaining -= chunk.length;
      continue;
    }
    // Keep the tail, aligned to a whole 16-bit sample.
    const take = remaining - (remaining % 2);
    chunks.unshift(chunk.subarray(chunk.length - take));
    remaining = 0;
  }
  return Buffer.concat(chunks).toString("base64");
}

/**
 * Classify the current partial as a real turn-taking interruption, or as a
 * backchannel that must not stop the interviewer. Called at most twice per
 * speech segment (attempt plus one retry after the partial grows).
 */
async function runBargeDecision(entry: StreamSession): Promise<void> {
  clearBargeTimer(entry);
  if (streams.get(entry.id) !== entry) return;
  if (!entry.turnDecisionEnabled || !entry.agentSpeaking) return;
  if (entry.bargeDecisionDone || entry.bargeDecisionInFlight) return;
  if (entry.bargeDecisionCalls >= BARGE_MAX_CALLS) {
    entry.bargeDecisionDone = true;
    return;
  }
  const transcript = entry.bargeDecisionText.trim();
  if (!transcript) return;
  // Too little audio to judge: a later PCM window re-triggers this.
  if (segmentAudioBytes(entry) < BARGE_MIN_PCM_BYTES) return;
  // A retry only makes sense when the partial actually grew.
  if (entry.bargeDecisionCalls > 0 && transcript === entry.bargeDecisionAttemptedText) {
    entry.bargeDecisionDone = true;
    return;
  }

  const generation = entry.bargeDecisionGeneration;
  entry.bargeDecisionInFlight = true;
  entry.bargeDecisionCalls += 1;
  entry.bargeDecisionAttemptedText = transcript;
  try {
    let decision = null as Awaited<ReturnType<typeof decideBargeIn>>;
    try {
      decision = await decideBargeIn({
        apiKey: entry.decisionApiKey,
        pcmBase64: recentAudioBase64(entry, BARGE_WINDOW_PCM_BYTES),
        mimeType: TURN_DECISION_MIME_TYPE,
        transcript,
      });
    } catch {
      decision = null;
    }
    // Teardown or a new speech segment makes this result stale.
    if (streams.get(entry.id) !== entry || entry.bargeDecisionGeneration !== generation) return;
    if (decision?.yield === true) {
      entry.push(`data: {"type":"yield"}\n\n`);
      entry.bargeDecisionDone = true;
      return;
    }
    if (entry.bargeDecisionCalls < BARGE_MAX_CALLS) {
      // Exactly one retry, and only if the partial has grown by then.
      entry.bargeDecisionTimer = setTimeout(() => {
        void runBargeDecision(entry);
      }, BARGE_DECISION_RETRY_MS);
      return;
    }
    entry.bargeDecisionDone = true;
  } finally {
    if (entry.bargeDecisionGeneration === generation) entry.bargeDecisionInFlight = false;
  }
}

/** Arm the 450 ms window for a qualifying partial, or fire once PCM is ready. */
function scheduleBargeDecision(entry: StreamSession): void {
  if (!entry.turnDecisionEnabled || !entry.agentSpeaking) return;
  if (entry.bargeDecisionDone || entry.bargeDecisionInFlight) return;
  if (entry.bargeDecisionTimer) return;
  if (entry.bargeDecisionCalls >= BARGE_MAX_CALLS) return;
  if (!entry.bargeDecisionText.trim()) return;
  if (segmentAudioBytes(entry) >= BARGE_MIN_PCM_BYTES) {
    void runBargeDecision(entry);
    return;
  }
  entry.bargeDecisionTimer = setTimeout(() => {
    void runBargeDecision(entry);
  }, BARGE_DECISION_DELAY_MS);
}

/** Replace the pending 450 ms wait as soon as ~300 ms of PCM is buffered. */
function triggerBargeDecisionIfReady(entry: StreamSession): void {
  if (!entry.bargeDecisionTimer) return;
  // Accelerate only the initial wait. Once a call has run, this timer is the
  // 1200 ms retry: leave it armed so a richer partial that arrives before the
  // retry is the one that gets evaluated.
  if (entry.bargeDecisionCalls > 0) return;
  if (!entry.bargeDecisionText.trim()) return;
  if (segmentAudioBytes(entry) < BARGE_MIN_PCM_BYTES) return;
  clearBargeTimer(entry);
  void runBargeDecision(entry);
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
  const text = appendTranscript(
    segmentsText(entry.turnSegments),
    segmentsText(entry.pendingSegments),
  );
  if (text.trim()) emitTranscript(entry, text);
}

/**
 * Append a finalized provider delta in capture order. SMART deltas are already
 * the new tail of the session, so repeated opening words are real speech and
 * must never be treated as a cumulative replacement.
 */
function appendTranscript(previous: string, next: string): string {
  const before = previous.trim();
  const incoming = next.trim();
  if (!before) return incoming;
  if (!incoming) return before;
  return `${before} ${incoming}`;
}

/**
 * Combine a cumulative interim/raw provider hypothesis with the caption so far.
 * A chunk that already includes the prefix replaces it; a fresh segment is
 * appended. Finalized deltas use `appendTranscript` instead.
 */
function combineTranscript(previous: string, next: string): string {
  const before = previous.trim();
  const incoming = next.trim();
  if (!before) return incoming;
  if (!incoming) return before;
  if (incoming === before || incoming.startsWith(`${before} `)) return incoming;
  return `${before} ${incoming}`;
}

/** Lower-case letters and digits only: stale-snapshot comparison ignores formatting. */
function comparableTranscript(text: string): string {
  let comparable = "";
  for (const char of text) {
    if (/[\p{L}\p{N}]/u.test(char)) comparable += char.toLowerCase();
  }
  return comparable;
}

interface CumulativeWord {
  /** UTF-16 index where this word starts in the provider text. */
  start: number;
  /** Lower-case word used for alignment. */
  normalized: string;
}

function cumulativeWords(text: string): CumulativeWord[] {
  const words: CumulativeWord[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    words.push({ start: match.index ?? 0, normalized: match[0].toLowerCase() });
  }
  return words;
}

/**
 * Index in `incoming` where a trailing repeat of the committed text begins, or
 * -1. A provider that appends the previous answer to the new one (instead of
 * the other way round) would otherwise mingle two answers into one.
 */
function cumulativeTrailingRepeatCut(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): number {
  if (committed.length < CUMULATIVE_SUFFIX_MIN_WORDS) return -1;
  if (incoming.length <= committed.length) return -1;
  const start = incoming.length - committed.length;
  for (let offset = 0; offset < committed.length; offset += 1) {
    if (incoming[start + offset]!.normalized !== committed[offset]!.normalized) return -1;
  }
  return start;
}

/** Shortest committed run that is treated as a repeated answer at the end. */
const CUMULATIVE_SUFFIX_MIN_WORDS = 2;
const CUMULATIVE_ANCHOR_MAX_WORDS = 12;
/** Shortest anchor trusted to locate where the committed text ends. */
const CUMULATIVE_ANCHOR_MIN_WORDS = 6;
/** Words compared when checking that a snapshot still carries the committed opening. */
const CUMULATIVE_OPENING_WORDS = 4;
/**
 * Shortest snapshot that can be dismissed as a replay of committed text. A
 * shorter one is treated as a restarted answer: "I used React." after a long
 * committed sentence is new speech that merely prefixes it.
 */
const CUMULATIVE_STALE_MIN_WORDS = 6;

/**
 * True while a snapshot still carries the beginning of the committed text, so
 * an anchor inside it describes the same answer. A revision inside the opening
 * is tolerated; a different opening means the provider restarted.
 */
function sharesCommittedOpening(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): boolean {
  if (committed.length === 0 || incoming.length === 0) return false;
  if (committed[0]!.normalized !== incoming[0]!.normalized) return false;
  const compared = Math.min(CUMULATIVE_OPENING_WORDS, committed.length, incoming.length);
  let matches = 0;
  for (let index = 0; index < compared; index += 1) {
    if (committed[index]!.normalized === incoming[index]!.normalized) matches += 1;
  }
  // Allow one revised word inside the opening (SMART re-decodes as it grows).
  return matches >= Math.max(2, compared - 1);
}

/**
 * Index in `incoming` just past the earliest occurrence of the longest trailing
 * run of `committed` words, or -1 when no run of the minimum length occurs.
 */
function cumulativeAnchorCut(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): number {
  const longest = Math.min(
    CUMULATIVE_ANCHOR_MAX_WORDS,
    committed.length,
    incoming.length,
  );
  for (let size = longest; size >= CUMULATIVE_ANCHOR_MIN_WORDS; size -= 1) {
    const anchor = committed.slice(committed.length - size);
    for (let start = 0; start + size <= incoming.length; start += 1) {
      let matches = true;
      for (let offset = 0; offset < size; offset += 1) {
        if (incoming[start + offset]!.normalized !== anchor[offset]!.normalized) {
          matches = false;
          break;
        }
      }
      if (matches) return start + size;
    }
  }
  return -1;
}

/** How a provider cumulative snapshot relates to what this bridge already has. */
type CumulativeReduction =
  /** Words after the committed prefix: the new tail of the open answer. */
  | { kind: "tail"; delta: string }
  /** The snapshot repeats already-delivered text only; it contributes nothing. */
  | { kind: "stale" }
  /** The provider restarted its cumulative; the snapshot is a whole new answer. */
  | { kind: "restart"; delta: string };

/**
 * Reduce a provider cumulative snapshot to the words that are new speech.
 *
 * `subtractCommittedText` aligns the committed prefix exactly and returns the
 * whole incoming text once SMART has revised a word inside it. On a long-lived
 * bridge that fallback replays every earlier answer into the next one, which is
 * how committed answers leak into later transcripts. The guards below keep one
 * contribution per spoken word without losing a restarted answer:
 *  - a snapshot that only repeats text the provider already delivered (a stale
 *    or rolled-back hypothesis) is not new speech;
 *  - a snapshot whose trailing committed words are still intact (a SMART
 *    revision left them untouched) yields only what follows them;
 *  - otherwise the provider restarted its cumulative, so the whole snapshot is
 *    the new answer.
 */
function reduceCumulativeSnapshot(
  baseline: string,
  watermark: string,
  raw: string,
): CumulativeReduction {
  const delta = subtractCommittedText(baseline, raw);
  if (delta !== raw) return { kind: "tail", delta };

  const incomingWords = cumulativeWords(raw);
  if (watermark) {
    const delivered = comparableTranscript(watermark);
    const incoming = comparableTranscript(raw);
    if (incoming.length > 0 && incoming.length < delivered.length && delivered.startsWith(incoming)) {
      // A shorter snapshot is either a retraction of words this segment has not
      // settled yet (SMART replaces its buffer) or a replay of committed text.
      const unsettled = delivered.slice(comparableTranscript(baseline).length);
      if (unsettled.length > incoming.length && unsettled.startsWith(incoming)) {
        return { kind: "restart", delta: raw };
      }
      // Whole earlier answers are the replay shape; a short snapshot that only
      // prefixes a longer answer is a restarted answer and must be kept.
      if (incomingWords.length >= CUMULATIVE_STALE_MIN_WORDS) return { kind: "stale" };
      return { kind: "restart", delta: raw };
    }
  }

  if (baseline) {
    const committed = cumulativeWords(baseline);
    // A provider that appends the new answer in front of the previous one puts
    // the committed answer at the end of the snapshot. Strip it instead of
    // committing two answers as one.
    const repeat = cumulativeTrailingRepeatCut(committed, incomingWords);
    if (repeat !== -1) {
      const lead = raw.slice(0, incomingWords[repeat]!.start).trim();
      if (cumulativeWords(lead).length >= CUMULATIVE_SUFFIX_MIN_WORDS) {
        return { kind: "tail", delta: lead };
      }
    }
    // Only anchor inside a snapshot that still carries the committed opening.
    // Otherwise the provider restarted and the snapshot is a new answer that
    // merely shares its tail with the committed text.
    if (sharesCommittedOpening(committed, incomingWords)) {
      const cut = cumulativeAnchorCut(committed, incomingWords);
      if (cut !== -1) {
        const next = incomingWords[cut];
        const tail = next ? raw.slice(next.start).trim() : "";
        return tail ? { kind: "tail", delta: tail } : { kind: "stale" };
      }
    }
  }

  return { kind: "restart", delta: raw };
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
  // A provider boundary ends this speech segment for early barge-in purposes.
  resetBargeDecision(entry);
  const text = entry.segmentTranscript.trim();
  entry.segmentTranscript = "";
  // SMART's final is cumulative for the whole provider session. Remember this
  // raw final so the next one can be reduced to only its new tail.
  const cumulative = entry.segmentCumulative.trim();
  entry.segmentCumulative = "";
  if (cumulative) entry.providerBaseline = cumulative;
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
    // Still in progress: no transcript. The newest caption already contains
    // this answer plus any queued segment, so re-emitting a partial from
    // `turnSegments` would make the caption regress when a newer segment has
    // already been shown. Incomplete decisions never change the candidate's
    // text.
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
  // A provider failure is reported only after the transcript above, so the
  // terminal error cannot make the client close before it processes the answer.
  if (entry.terminalError) {
    entry.push(`data: ${JSON.stringify({ type: "error", message: entry.terminalError })}\n\n`);
  }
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
      resolved = await resolveForOutboundCall(interview.userId, "asr", {
      mode: runtimeModeForSession(interview.runtimeMode),
    });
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
              // Only classify once the interviewer is actually speaking and the
              // client has not started its mic-off flush; a backchannel must
              // never stop them. Captions above still process during flush.
              if (!entry.endRequested && entry.turnDecisionEnabled && entry.agentSpeaking) {
                entry.bargeDecisionText = text;
                scheduleBargeDecision(entry);
              }
            },
            // Cumulative chunks are a live caption only. The semantic gate
            // decides whether the candidate actually finished; only then is a
            // single transcript emitted for the browser to persist.
            onTranscript: (text) => {
              if (!entry) return;
              // SMART returns the cumulative session transcript. Only its new
              // tail belongs to this answer; the rest was already committed
              // (or is already part of the open answer).
              const raw = text.trim();
              if (!raw) return;
              const reduction = reduceCumulativeSnapshot(
                entry.providerBaseline,
                entry.providerWatermark,
                raw,
              );
              if (reduction.kind === "stale") {
                // A rolled-back snapshot must not rewind the cursor, clear the
                // open segment or re-emit words that were already delivered.
                return;
              }
              entry.segmentCumulative = raw;
              entry.providerWatermark = raw;
              entry.segmentTranscript = reduction.delta;
              if (!reduction.delta) return;
              entry.push(
                `data: ${JSON.stringify({ type: "partial", text: appendTranscript(captionText(entry), reduction.delta) })}\n\n`,
              );
            },
            onFinal: () => {
              if (!entry) return;
              const current = entry;
              // Freeze this segment's PCM at the first provider boundary of
              // the settle window. Windows relayed afterwards belong to the
              // next segment; a later final in the same window must not join
              // them to this answer or clear them.
              if (!current.finalizingAudio) {
                current.finalizingAudio = current.segmentAudio;
                current.segmentAudio = [];
              }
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
                const current = entry;
                // A final boundary that reached us just before the failure is
                // settled input: promote it instead of dropping its answer.
                if (current.finalTimer) {
                  clearFinalTimer(current);
                  handleProviderFinal(current);
                }
                // Discard only unsettled input. Finalized segments stay for
                // cleanup's flush, and an in-flight decision may still commit.
                discardUnsettledInput(current);
                current.terminalError = message;
                if (current.decisionInFlight || current.finalTimer) {
                  scheduleCleanup(current, 0);
                  return;
                }
                cleanup(id);
                return;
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
          tokenHash: hashInvitationToken(token),
          createdAt: Date.now(),
          push,
          closeSse,
          removeAbort: () => request.signal.removeEventListener("abort", onAbort),
          endRequested: false,
          queued: new Map(),
          drainInFlight: null,
          segmentTranscript: "",
          segmentCumulative: "",
          providerBaseline: "",
          providerWatermark: "",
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
          agentSpeaking: false,
          lastSpeakingSequence: -1,
          bargeDecisionInFlight: false,
          bargeDecisionDone: false,
          bargeDecisionCalls: 0,
          bargeDecisionText: "",
          bargeDecisionAttemptedText: "",
          bargeDecisionGeneration: 0,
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
    // The bridge is opened by an authenticated GET that already resolved this
    // token and recorded the owning session. Re-reading that row on every audio
    // window cost a database round trip per 256 ms of speech, which by itself
    // put the relay behind real time, so the in-memory stream is the authority
    // while it lives: the URL still has to hash to this stream's own token.
    const entry = streams.get(streamId);
    if (!entry || entry.tokenHash !== hashInvitationToken(token)) {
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

/**
 * Soft control: the interviewer's TTS started (`speaking: true`) or stopped.
 * This never touches the PCM arrival-order chain; it only gates the early
 * barge-in classifier so a candidate's backchannel during silence is ignored.
 */
export async function PUT(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/asr/stream">,
): Promise<Response> {
  try {
    const parsed = speakingSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return jsonError(400, "invalid_input", "Invalid speaking control payload.");
    }
    const { token } = await ctx.params;
    // Speaking control arrives several times per interviewer turn, so it uses
    // the same in-memory authority as the audio relay instead of re-reading the
    // interview row. The URL token must still hash to the token that opened
    // this bridge. DELETE keeps the database path: it needs the row to
    // finalise.
    const entry = streams.get(parsed.data.streamId);
    if (!entry || entry.tokenHash !== hashInvitationToken(token)) {
      return jsonError(404, "invitation_not_found", "This interview link is not available.");
    }
    const { speaking, sequence } = parsed.data;
    // A report the client abandoned on timeout may still reach the server after
    // a newer one. With a sequence, only a strictly newer state is accepted;
    // the ignored update must not touch speaking state or barge decisions.
    if (sequence !== undefined) {
      if (sequence <= entry.lastSpeakingSequence) {
        return new Response(null, { status: 204 });
      }
      entry.lastSpeakingSequence = sequence;
    }
    // A fresh interviewer turn deserves a fresh early-decision budget. Any
    // change of speaking state fences a pending result: a late yield must not
    // arrive after playback stopped, and an idempotent repeat of `true` must
    // not clear a decision already in flight. Updates without a sequence keep
    // the legacy behavior above.
    if (speaking !== entry.agentSpeaking) resetBargeDecision(entry);
    entry.agentSpeaking = speaking;
    return new Response(null, { status: 204 });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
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
    // The candidate has finished speaking: no early yield is needed anymore.
    resetBargeDecision(entry);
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
