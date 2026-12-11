import { randomUUID } from "node:crypto";
import { generateStructured, type StructuredOptions } from "@/lib/ai/llm";
import { assertTtsWireSupported, isFishAudio, TtsError, type SynthesizedSpeech } from "@/lib/ai/tts";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { CandidateRolledBackError, TurnLeaseLostError, UnitConflictError } from "@/lib/interview/unit-conflict";
import { replyIdempotencyKey } from "@/lib/interview/reply-key";
import { resolveForOutboundCall } from "@/lib/providers/config";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import { InterviewError } from "./service";
import { DEFAULT_PRIMARY_QUESTIONS } from "./question-plan";
import {
  interviewOpening,
  interviewOpeningInstruction,
} from "./interview-opening.mjs";
import { IDEMPOTENCY_KEY_PATTERN } from "@/lib/utils/constants";
import { z } from "zod";

/**
 * Token-scoped live interview turn engine (FR-INTERVIEW-002/003/004; TT-8/11).
 * A link grants exactly one interview's conversation: no account session, no
 * other interviews, no profile data. Each turn persists the candidate message
 * and the interviewer reply chronologically, groups them into assessment
 * units (a new primary question opens a unit; follow-ups join the active one)
 * and is idempotent on the candidate's key.
 */

export interface RoomContext {
  sessionId: string;
  userId: string;
  jobRole: string;
  jobDescription: string | null;
  experienceLevel: string | null;
  techStack: string[];
  questionCount: number | null;
  evaluationMode: string;
  /** Owner-provided profile background, used only to tailor questions. */
  candidateContext?: string | null;
  /** Runtime chosen when the interview was created, used for mode-conflict errors. */
  runtimeMode?: string;
  /** Route snapshotted at creation; live rooms must not drift to a newer row. */
  providerSnapshot?: {
    providerName: string;
    providerType: string;
    modelId: string;
    capability: string;
  } | null;
  status: string;
  /** Fixed primary questions generated at confirmation, in ask order. */
  plannedQuestions?: string[];
}

export interface TranscriptEntry {
  sequenceNumber: number;
  speakerType: string;
  messageKind: string;
  contentText: string;
  assessmentUnitId: string | null;
  /**
   * Internal eligibility marker for legacy replay — never the raw idempotency
   * key. New candidate and reply rows carry a derived key; rows written before
   * reply keys existed have none. Adjacency alone must not identify a reply.
   */
  hasIdempotencyKey?: boolean;
  /**
   * Caption item id published for this live line, so the client can reconcile a
   * persisted turn with its own live caption by identity instead of by text.
   * Null on typed turns and on rows written before captions carried ids.
   */
  captionItemId?: string | null;
  /**
   * Durable terminal decision stored on an interviewer reply. Legacy rows have
   * null and fall back to the exact cached decision or count-at-reply inference.
   */
  terminalDecision?: boolean | null;
}

/** One finalized native-realtime line, as delivered by the room client. */
export interface RealtimeTranscriptMessage {
  speaker: "candidate" | "interviewer";
  contentText: string;
  /** Client-generated event id: repeated deliveries are idempotent. */
  clientId: string;
  /**
   * Identity of the caption frame this line was spoken as. Stored so a live
   * caption (which is truncated for transport) still matches its own turn.
   */
  captionItemId?: string | null;
}

export type RoomCompletion =
  | "completed"
  /** Another request already completed the room before this locked write. */
  | "already_completed"
  | "superseded"
  | "not_active";

export interface RoomStore {
  context(token: string): Promise<RoomContext | null>;
  messages(sessionId: string): Promise<TranscriptEntry[]>;
  /** Finds an existing candidate message by idempotency key (replay path). */
  findCandidateByKey(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<TranscriptEntry | null>;
  /**
   * Finds the interviewer reply durably associated with a derived reply key.
   * This survives a different instance's cached turn decision, so a retry can
   * replay the persisted reply instead of rejecting it as a content mismatch.
   *
   * `candidateSequenceNumber` identifies the answer this reply belongs to. It
   * is required to accept a legacy bare-digest key, which is also a valid
   * realtime client id and must only be trusted when the row directly follows
   * that answer.
   */
  findReplyByKey(
    sessionId: string,
    idempotencyKey: string,
    candidateSequenceNumber?: number,
  ): Promise<TranscriptEntry | null>;
  activate(sessionId: string): Promise<"activated" | "already_active" | "rejected">;
  /**
   * Claims the DB-backed per-session turn lease. Returns null when an unexpired
   * lease is already held (another turn is running); an expired lease is taken
   * over. The token identifies this turn for every fenced write below.
   */
  claimTurnLease(sessionId: string): Promise<string | null>;
  /** Renews (or throws `TurnLeaseLostError` when the token was taken over). */
  assertTurnLease(sessionId: string, token: string): Promise<void>;
  /** Clears the lease only when this turn still owns the token. */
  releaseTurnLease(sessionId: string, token: string): Promise<void>;
  appendCandidate(
    sessionId: string,
    contentText: string,
    idempotencyKey: string | undefined,
    assessmentUnitId: string | null,
    options?: { turnToken?: string },
  ): Promise<{ entry: TranscriptEntry; created: boolean }>;
  /**
   * `created` is false when an interviewer reply already stored under the same
   * durable key was reused instead of inserting this turn's generated text.
   * `expectedOpenUnitId` is checked under the session-row lock: the follow-up is
   * refused when that assessment unit is no longer open.
   */
  appendInterviewer(
    sessionId: string,
    contentText: string,
    messageKind: string,
    assessmentUnitId: string | null,
    idempotencyKey?: string | null,
    expectedOpenUnitId?: string | null,
    options?: {
      turnToken?: string;
      candidateIdempotencyKey?: string;
      terminalDecision?: boolean;
    },
  ): Promise<{ entry: TranscriptEntry; created: boolean }>;
  /**
   * Opens the next unit and stores its first message in ONE locked transaction.
   * `expectedPrimaryCount` is the caller's snapshot: when another turn stored a
   * primary question first, the write is rejected instead of duplicating it.
   * `idempotencyKey` durably associates the question with the candidate retry
   * key that generated it.
   *
   * `created` is false when another instance already stored the reply for that
   * key: the caller must replay the stored reply instead of applying the text
   * and terminal decision it generated.
   */
  appendInterviewerWithNewUnit(
    sessionId: string,
    contentText: string,
    expectedPrimaryCount?: number,
    idempotencyKey?: string | null,
    options?: {
      turnToken?: string;
      candidateIdempotencyKey?: string;
      terminalDecision?: boolean;
    },
  ): Promise<{ entry: TranscriptEntry; created: boolean }>;
  activeUnit(sessionId: string): Promise<string | null>;
  // Both sides combined: the atomic open+append used by the runtime batch for
  // primary questions, plus our explicit unit lifecycle/rollback hooks used for
  // conflict recovery. `unitNumber` is optional so legacy callers still work.
  openUnit(sessionId: string, unitNumber?: number): Promise<string>;
  closeUnit(unitId: string): Promise<void>;
  /**
   * Deletes a unit opened for a primary question whose reply never persisted,
   * so the retry can re-open the same unit number instead of colliding with an
   * empty orphaned unit.
   */
  rollbackUnit(unitId: string): Promise<void>;
  /**
   * Completes the session under the same row lock used by question writes.
   * With `afterCandidateSequence`, completion is refused while any primary or
   * follow-up question or candidate answer exists after that candidate, so a
   * question or newer answer committed during the turn can never be closed
   * unanswered. A closing acknowledgement does not block completion.
   */
  complete(
    sessionId: string,
    options?: { afterCandidateSequence?: number; turnToken?: string },
  ): Promise<RoomCompletion | void>;
  /**
   * Deletes the candidate message identified by (session, idempotency key)
   * when its turn could not be completed (unit conflict). Returns whether a
   * row was removed, so the caller can reject instead of persisting an
   * unanswered candidate message.
   *
   * With `unlessReplyKey`, the reply check and the delete share the
   * interview-session row lock: when a reply already exists under that derived
   * key the candidate is preserved and the call returns false, so a conflict
   * recovery can replay the stored reply instead of deleting an answer that
   * already has a response. The reply save path takes the same row lock, so the
   * check is ordered against it. The exact key always identifies the reply; a
   * pre-prefix bare-digest alias is trusted only when `candidateSequenceNumber`
   * is supplied and the alias row is that candidate's immediate successor.
   * Without `candidateSequenceNumber` only the exact key matches, so a stray
   * bare-digest row cannot block an unanswered candidate's deletion.
   *
   * With `turnToken`, the delete is fenced on the DB turn lease inside that same
   * locked transaction: a stale attempt whose lease was taken over throws
   * `TurnLeaseLostError` instead of deleting a candidate a newer turn owns.
   */
  rollbackCandidate(
    sessionId: string,
    idempotencyKey: string,
    options?: {
      unlessReplyKey?: string;
      turnToken?: string;
      candidateSequenceNumber?: number;
    },
  ): Promise<boolean>;
  /** Appends one finalized native-realtime line (idempotent on clientId). */
  appendRealtimeMessage(
    sessionId: string,
    message: RealtimeTranscriptMessage,
  ): Promise<TranscriptEntry>;
  /** Positional form retained for pre-merge callers and DB tests. */
  appendRealtimeMessage(
    sessionId: string,
    speaker: "candidate" | "interviewer",
    contentText: string,
    clientId: string,
  ): Promise<TranscriptEntry>;
}

export interface RoomTurnInput {
  contentText: string;
  idempotencyKey?: string;
  /**
   * Assessment unit in which a retried answer was originally captured. Checked
   * only for an unseen key so a stale retry cannot attach to a newer question;
   * a stored key replays its existing candidate row unchanged.
   */
  expectedUnitId?: string | null;
}

export interface RoomTurnResult {
  messages: TranscriptEntry[];
  endCall: boolean;
  created: boolean;
  /** Bytes of the interviewer turn, base64 — null when no voice is configured. */
  audioBase64: string | null;
  /** Format of `audioBase64` (Gemini WAV, other wires MP3); null with no audio. */
  audioMimeType: string | null;
  /**
   * Sequence number of the exact stored interviewer reply the client may stream
   * through the token-scoped `/tts/stream` route when `audioBase64` is null.
   * Null when no eligible reply exists — notably a closing acknowledgement that
   * was rejected as superseded, so the client suppresses its farewell audio.
   */
  deferredInterviewerSequenceNumber: number | null;
}

export type RoomErrorCode =
  | "invitation_not_found"
  | "invalid_state"
  | "invalid_input"
  | "turn_pending"
  | "tts_unavailable"
  | "opening_unavailable"
  // A distinct signal for an answer that belongs to a question the room has
  // already left. Callers must not retry it, and the composed transport needs
  // to tell it apart from recoverable `invalid_state` failures (a pending
  // voice answer is released instead of blocking microphone restart).
  | "stale_answer";

export class RoomError extends Error {
  readonly code: RoomErrorCode;

  constructor(code: RoomErrorCode, message: string) {
    super(message);
    this.name = "RoomError";
    this.code = code;
  }
}

export const roomLlmOutputSchema = z
  .object({
    interviewerText: z.string().trim().min(1).max(2000),
    // Keep the LLM-facing "transition" vocabulary from the runtime batch, but
    // map it to the DB domain (`acknowledgement`) before persisting — a closing
    // remark is never independently evaluated (FR-TRANSCRIPT-004).
    messageKind: z.enum(["primary_question", "follow_up_question", "transition"]),
    endCall: z.boolean(),
  })
  .strict();
export type RoomLlmOutput = z.infer<typeof roomLlmOutputSchema>;

/**
 * TTS resolution at the route boundary. In custom mode speech output is
 * required: a null route or an unsupported wire fails the turn. The typed
 * route keeps this optional only for non-custom (legacy/realtime) sessions.
 */
export interface RoomTtsDeps {
  /**
   * Composed TTS for typed-turn speech resolves mode-agnostically (see the
   * rule at the LLM resolution site): the runtime mode governs which
   * interviewer pipeline runs, not which row may supply a composed
   * capability, and a realtime row need not carry `tts`.
   */
  resolveRoute: (userId: string) => Promise<ProviderRoute | null>;
  synthesize: (route: ProviderRoute, text: string) => Promise<SynthesizedSpeech>;
}

export interface RoomDeps {
  store?: RoomStore;
  resolveRoute?: (userId: string) => Promise<ProviderRoute>;
  generate?: (
    route: ProviderRoute,
    options: StructuredOptions<RoomLlmOutput>,
  ) => Promise<RoomLlmOutput>;
  tts?: RoomTtsDeps;
  /**
   * Fish Audio only: return the persisted text without waiting for synthesis.
   * The browser then calls the token-scoped TTS stream and plays PCM while the
   * turn text is already visible. Non-Fish providers keep the unary path.
   */
  deferTts?: boolean;
}

export const MAX_PRIMARY_QUESTIONS = DEFAULT_PRIMARY_QUESTIONS;

/**
 * In-process claim for a (session, idempotency key) turn currently generating.
 * It prevents two concurrent submissions of the same key from both generating
 * and persisting a reply. The loser gets `turn_pending` and retries later (then
 * replaying the finalized turn, or resuming if the owner failed and released the
 * claim). Multi-process deployments need a shared lease instead — noted in the
 * slice report.
 */
const TURN_CLAIM_TTL_MS = 120_000;
const turnClaims = new Map<string, { token: number; startedAt: number }>();
let turnClaimSequence = 0;

/**
 * Re-checks that this turn still owns the DB session lease before a write, and
 * renews the lease while the turn makes progress. The DB lease is authoritative
 * across processes: a turn that outlives its lease can still append an
 * acknowledgement/follow-up or complete after a newer turn has taken over
 * unless every write re-checks the token. Renewing at each write makes the TTL
 * a stall guard rather than a total-time limit.
 */
async function assertSessionTurn(
  store: RoomStore,
  sessionId: string,
  token: string,
): Promise<void> {
  try {
    await store.assertTurnLease(sessionId, token);
  } catch (error) {
    if (error instanceof TurnLeaseLostError) {
      throw new RoomError(
        "turn_pending",
        "Another answer is still being processed. Try again in a moment.",
      );
    }
    throw error;
  }
}

/** Maps a fenced write's lost-lease/rolled-back-candidate failure to a room error. */
function mapWriteConflict(error: unknown): never {
  if (error instanceof TurnLeaseLostError) {
    throw new RoomError(
      "turn_pending",
      "Another answer is still being processed. Try again in a moment.",
    );
  }
  if (error instanceof CandidateRolledBackError) {
    throw new RoomError(
      "invalid_state",
      "The interview moved to a new question before your answer could be processed. Send your answer for the current question again.",
    );
  }
  throw error;
}

/**
 * Rolls back the candidate row this attempt inserted. The delete is fenced on
 * the same lease as the reply write, so a takeover can land between the guard
 * and the rollback: map that lost lease to the retryable room contract instead
 * of letting it surface as an unhandled 500.
 */
async function rollbackCandidateOrConflict(
  store: RoomStore,
  sessionId: string,
  candidateKey: string,
  options: Parameters<RoomStore["rollbackCandidate"]>[2],
): Promise<boolean> {
  try {
    return await store.rollbackCandidate(sessionId, candidateKey, options);
  } catch (error) {
    mapWriteConflict(error);
  }
}

/**
 * Terminal decision made for a stored interviewer reply, keyed by the candidate
 * turn it answers. A retry must replay that decision instead of recomputing it
 * from the current question count: a later question must never turn an earlier
 * nonterminal reply into a terminal one. In-process only (the same limitation as
 * the turn claims); the durable fallback below compares the count AT the reply.
 */
const REPLY_DECISION_TTL_MS = 10 * 60_000;
interface ReplyTerminalDecision {
  terminal: boolean;
  recordedAt: number;
  /**
   * The exact reply this decision was made for. Recorded before the write, so
   * a retry can tell this turn's persisted reply apart from another writer's
   * interviewer message that happens to follow the candidate row.
   */
  replyContentText: string;
  replyMessageKind: string;
}
const replyTerminalDecisions = new Map<string, ReplyTerminalDecision>();

function recordReplyDecision(
  sessionId: string,
  idempotencyKey: string,
  terminal: boolean,
  reply: { contentText: string; messageKind: string },
): void {
  const now = Date.now();
  for (const [key, decision] of replyTerminalDecisions) {
    if (now - decision.recordedAt >= REPLY_DECISION_TTL_MS) {
      replyTerminalDecisions.delete(key);
    }
  }
  replyTerminalDecisions.set(`${sessionId}:${idempotencyKey}`, {
    terminal,
    recordedAt: now,
    replyContentText: reply.contentText,
    replyMessageKind: reply.messageKind,
  });
}

function storedReplyDecision(
  sessionId: string,
  idempotencyKey: string,
): ReplyTerminalDecision | null {
  const key = `${sessionId}:${idempotencyKey}`;
  const decision = replyTerminalDecisions.get(key);
  if (!decision) return null;
  if (Date.now() - decision.recordedAt >= REPLY_DECISION_TTL_MS) {
    replyTerminalDecisions.delete(key);
    return null;
  }
  return decision;
}

/**
 * Put back the decision that a keyed append found before this turn optimistically
 * recorded its own generated text. Used when the append reused a reply another
 * writer had already stored, so the stored reply keeps its own decision.
 *
 * Only restore when the current entry is still exactly this turn's optimistic
 * write. A stalled turn can be taken over after its lease expires: the takeover
 * records its own decision and saves a reply, and the stalled append can return
 * that reused reply afterwards. Restoring the stalled turn's pre-write value
 * would then delete the takeover's decision and lose its completion.
 */
function restoreReplyDecision(
  sessionId: string,
  idempotencyKey: string,
  priorDecision: ReplyTerminalDecision | null,
  optimisticDecision: ReplyTerminalDecision | null,
): void {
  const key = `${sessionId}:${idempotencyKey}`;
  const current = replyTerminalDecisions.get(key);
  const currentIsOptimistic =
    optimisticDecision !== null &&
    current !== undefined &&
    current.terminal === optimisticDecision.terminal &&
    current.replyContentText === optimisticDecision.replyContentText &&
    current.replyMessageKind === optimisticDecision.replyMessageKind;
  // Another turn replaced this entry while the append was stalled: preserve it.
  if (!currentIsOptimistic) return;
  if (priorDecision) replyTerminalDecisions.set(key, priorDecision);
  else replyTerminalDecisions.delete(key);
}

function claimTurn(sessionId: string, idempotencyKey: string): number | null {
  const key = `${sessionId}:${idempotencyKey}`;
  const existing = turnClaims.get(key);
  if (existing) {
    if (Date.now() - existing.startedAt < TURN_CLAIM_TTL_MS) return null;
    // A crashed owner's lease expired: take it over and resume.
  }
  const token = ++turnClaimSequence;
  turnClaims.set(key, { token, startedAt: Date.now() });
  return token;
}

function releaseTurnClaim(sessionId: string, idempotencyKey: string, token: number): void {
  const key = `${sessionId}:${idempotencyKey}`;
  if (turnClaims.get(key)?.token === token) turnClaims.delete(key);
}

/**
 * The candidate's configured count wins, but a generated plan can only ever
 * ask the questions it contains. Legacy sessions without a plan keep the
 * fixed cap.
 */
function primaryQuestionLimit(context: RoomContext): number {
  const configured = context.questionCount ?? MAX_PRIMARY_QUESTIONS;
  const planned = context.plannedQuestions?.length ?? 0;
  return planned > 0 ? Math.min(configured, planned) : configured;
}

function roomInstructions(context: RoomContext, primaryCount: number): string {
  const planned = context.plannedQuestions ?? [];
  const limit = primaryQuestionLimit(context);
  const nextPlanned = primaryCount < planned.length ? planned[primaryCount] : null;
  return [
    "You are the AIMIS AI interviewer in a live mock interview.",
    `Target role: ${context.jobRole}. Job description: ${context.jobDescription ?? "not supplied"}. Experience level: ${context.experienceLevel ?? "not supplied"}. Topics: ${context.techStack.join(", ") || "not supplied"}. Target question count: ${limit}. Evaluation mode: ${context.evaluationMode}.`,
    context.candidateContext
      ? `Candidate-provided profile (use it only to tailor questions; do not invent details beyond it): ${context.candidateContext}`
      : "",
    "Ask short, focused questions and never invent facts about the candidate.",
    primaryCount === 0
      ? interviewOpeningInstruction(context)
      : `You have asked ${primaryCount} of ${limit} primary questions. Continue from the transcript below.`,
    planned.length > 0
      ? `The primary questions are fixed and pre-approved. Ask them in order. ${nextPlanned ? `The next planned primary question is: "${nextPlanned}".` : "There are no planned primary questions left."} When you are ready to move to the next primary question, set messageKind to primary_question; the server will use the exact planned question. Never invent, rewrite or repeat a primary question.`
      : "Use primary_question only for a new assessment area; use follow_up_question to probe the candidate's last answer. Never repeat a question or topic already in the transcript; if the candidate asks to continue an earlier answer, use a follow_up_question in that unit.",
    "Use follow_up_question only to clarify or probe the candidate's last answer; never use a follow-up to introduce a new topic or a new primary question.",
    "If the candidate's answer is brief, vague or missing concrete evidence, ask one follow_up_question before moving to the next primary question. Do not treat a short answer as complete just because the candidate stopped speaking.",
    "Use transition only for a brief closing remark; it is stored as an acknowledgement and never independently evaluated.",
    primaryCount >= limit
      ? "The primary-question budget is exhausted. Do NOT ask another primary_question. Reply with a brief closing follow_up_question (for example, thanking the candidate) and set endCall=true."
      : "Set endCall=true only after the interview is genuinely complete. Choose at most one follow-up per answer.",
  ].join(" ");
}

/**
 * Session instructions for the native realtime (Gemini Live) interviewer
 * (FR-INTERVIEW-003, TT-9). The live model must be configured exactly like
 * the typed-path interviewer: same role, same context, same question budget.
 * The SDK delivers the config twice — baked into the server-minted client
 * secret and sent as a `session-update` by the browser (both paths verified
 * in the AI SDK source) — so this one builder is the single source of truth
 * for what the live interviewer is told. The turn-schema vocabulary
 * (primary_question/follow_up_question/endCall) is typed-path specific and
 * deliberately absent here.
 */
export function buildLiveInterviewInstructions(context: RoomContext): string {
  const planned = context.plannedQuestions ?? [];
  return [
    "You are the AIMIS AI interviewer conducting a live voice mock interview.",
    `Target role: ${context.jobRole}. Job description: ${context.jobDescription ?? "not supplied"}. Experience level: ${context.experienceLevel ?? "not supplied"}. Topics: ${context.techStack.join(", ") || "not supplied"}. Evaluation mode: ${context.evaluationMode}.`,
    context.candidateContext
      ? `Candidate-provided profile (use it only to tailor questions; do not invent details beyond it): ${context.candidateContext}`
      : "",
    "This is a mock interview: interview the candidate about the target role, not a real hiring decision.",
    "Ask short, focused questions one at a time and never invent facts about the candidate.",
    planned.length > 0
      ? `Ask exactly these ${planned.length} primary questions in order, one at a time, without inventing or replacing them: ${planned.map((question, index) => `${index + 1}. ${question}`).join(" ")} Use follow-up questions only to clarify the candidate's last answer. Close the interview briefly once you have asked them all.`
      : `Ask at most ${primaryQuestionLimit(context)} main questions in total. Close the interview briefly once you have asked them.`,
  ].join(" ");
}

function hasPrimaryQuestion(messages: TranscriptEntry[]): boolean {
  return messages.some(
    (message) =>
      message.speakerType === "interviewer" && message.messageKind === "primary_question",
  );
}

/**
 * Sequence number of the stored opening question. A repeated opening request
 * returns the existing transcript and must still identify Q1 for deferred
 * audio, exactly like the response that first stored it.
 */
function storedPrimaryQuestionSequence(messages: TranscriptEntry[]): number | null {
  const index = messages.findIndex(
    (message) =>
      message.speakerType === "interviewer" &&
      message.messageKind === "primary_question",
  );
  if (index < 0) return null;
  // Only Q1 while it is still the transcript tail may be streamed as this
  // response's deferred audio. Once a later row exists (for example the
  // candidate already answered it), this response did not just ask Q1 and the
  // client must not play it again over the newer transcript.
  return index === messages.length - 1 ? messages[index]!.sequenceNumber : null;
}

/**
 * Recovers a turn whose candidate message AND interviewer reply already
 * persisted but whose response was lost (e.g. a network drop at completion).
 * Returns null when the reply is not stored yet and generation is still due.
 * Completion is re-asserted here because it may have failed after the reply
 * landed; the write is conditional and idempotent.
 */
async function replayStoredReply(
  context: RoomContext,
  store: RoomStore,
  candidate: TranscriptEntry,
  idempotencyKey: string | undefined,
  sessionTurnToken: string | undefined,
): Promise<RoomTurnResult | null> {
  const history = await store.messages(context.sessionId);
  const index = history.findIndex((m) => m.sequenceNumber === candidate.sequenceNumber);
  const next = index >= 0 ? history[index + 1] : undefined;
  const replyKey = idempotencyKey ? replyIdempotencyKey(idempotencyKey) : null;
  const associated = replyKey
    ? await store.findReplyByKey(context.sessionId, replyKey, candidate.sequenceNumber)
    : null;
  // The durable association identifies this turn's reply even when the cached
  // decision in THIS instance describes different valid text written by another
  // instance. Without an association, only the message immediately after the
  // candidate can be the reply, and only when it matches the exact cached
  // decision: an unrelated interviewer row can follow a failed reply write.
  const reply = associated ?? (next?.speakerType === "interviewer" ? next : undefined);
  if (!reply) return null;
  const replyIndex = history.findIndex((m) => m.sequenceNumber === reply.sequenceNumber);
  if (replyIndex < 0) return null;
  // A reply only belongs to this turn when nothing follows it. If a later turn
  // already stored a candidate answer or question, the room has moved on:
  // replaying the old terminal decision must not close an interview with a
  // newer question still unanswered.
  const hasLaterMessages = history.length > replyIndex + 1;

  // Replay the decision stored when this reply was generated. If none survives
  // (another process or a restart), infer only from the count AT the reply, not
  // the current total: a later question must never turn an earlier nonterminal
  // reply into a terminal one. Budget-ending replies are stored as
  // acknowledgements (a terminal follow-up is reclassified), so a non-terminal
  // follow-up here is a real probe that stays answerable.
  const primaryCountAtReply = history
    .slice(0, replyIndex + 1)
    .filter((message) => message.messageKind === "primary_question").length;
  const inferredClosing =
    primaryCountAtReply >= primaryQuestionLimit(context) &&
    reply.messageKind === "acknowledgement";
  const recordedDecision = idempotencyKey
    ? storedReplyDecision(context.sessionId, idempotencyKey)
    : null;
  const decisionMatchesReply =
    recordedDecision !== null &&
    recordedDecision.replyMessageKind === reply.messageKind &&
    recordedDecision.replyContentText === reply.contentText;
  // Never apply a stale cached decision to an unrelated adjacent row. The
  // durable association is the only alternative identity, and it is verified by
  // its own key rather than by position. A reply written before reply keys
  // existed has no association: accept the adjacent interviewer row as this
  // turn's saved follow-up only while the stored rows themselves identify it as
  // legacy. A keyed adjacent reply belongs to another turn — adjacency alone
  // must never replay it as this candidate's answer. Later rows do not by
  // themselves invalidate that identity; they only stop the reply from being
  // the tail, which completion and audio eligibility check separately below.
  if (!associated) {
    if (recordedDecision) {
      if (!decisionMatchesReply) return null;
    } else if (
      candidate.hasIdempotencyKey !== true ||
      next?.speakerType !== "interviewer" ||
      next.hasIdempotencyKey !== false
    ) {
      return null;
    }
    // Once the transcript has advanced, a keyless primary question is a newer
    // turn's opening, not this answer's saved legacy reply: replaying it would
    // swallow the newer question. A keyless follow-up or closing acknowledgement
    // remains identifiable as this answer's reply. This holds even when a
    // cached decision happens to match the adjacent row.
    if (
      hasLaterMessages &&
      next?.speakerType === "interviewer" &&
      next.hasIdempotencyKey === false &&
      next.messageKind !== "follow_up_question" &&
      next.messageKind !== "acknowledgement"
    ) {
      return null;
    }
  }
  const closing =
    context.status === "completed"
      ? true
      : // Prefer the decision persisted with the reply: it survives a restart or
        // cache expiry. Legacy rows (null) fall back to the exact cache or the
        // count-at-reply inference.
        typeof reply.terminalDecision === "boolean"
        ? reply.terminalDecision
        : decisionMatchesReply && recordedDecision
          ? recordedDecision.terminal
          : inferredClosing;

  // Re-assert completion only for a turn that is still the tail of the
  // transcript. A superseded terminal turn returns its stored reply without
  // completing; the newer turn owns the room now.
  let completeNow = closing && !hasLaterMessages;
  if (completeNow) {
    // The replay can re-assert completion; it must still own the session.
    if (sessionTurnToken !== undefined) {
      await assertSessionTurn(store, context.sessionId, sessionTurnToken);
    }
    let outcome: RoomCompletion | void;
    try {
      outcome = await store.complete(context.sessionId, {
        afterCandidateSequence: candidate.sequenceNumber,
        turnToken: sessionTurnToken,
      });
    } catch (error) {
      mapWriteConflict(error);
    }
    completeNow = outcome === "completed" || outcome === "already_completed";
  }
  const endCallNow = context.status === "completed" || completeNow;
  // Read the snapshot this response actually returns ONCE, after completion,
  // and decide from it. A newer question that lands between the first history
  // read and here makes the old reply no longer the tail; naming it for
  // deferred audio would play it over the newer question the client receives.
  const finalMessages = await store.messages(context.sessionId);
  const finalReplyIndex = finalMessages.findIndex(
    (message) => message.sequenceNumber === reply.sequenceNumber,
  );
  if (finalReplyIndex < 0) return null;
  const replyIsTail = finalReplyIndex === finalMessages.length - 1;
  return {
    messages: finalMessages,
    endCall: endCallNow,
    created: false,
    audioBase64: null,
    audioMimeType: null,
    // Any superseded reply must not be streamed: a stale follow-up would play
    // over the newer question, and a closing acknowledgement that lost to a
    // newer turn must not play as farewell audio. An already-completed
    // farewell replay may keep it.
    deferredInterviewerSequenceNumber:
      !replyIsTail || (closing && !endCallNow) ? null : reply.sequenceNumber,
  };
}

/**
 * A keyed append can return a reply another instance already persisted under
 * the same durable key. Reuse that stored reply and its own decision: this
 * turn's generated text, terminal flag and audio were never saved and must not
 * close the room.
 */
async function replayReusedReply(
  context: RoomContext,
  store: RoomStore,
  idempotencyKey: string | undefined,
  sessionTurnToken: string | undefined,
  priorDecision: ReplyTerminalDecision | null,
  optimisticDecision: ReplyTerminalDecision | null,
): Promise<RoomTurnResult> {
  if (idempotencyKey) {
    // Undo this turn's optimistic decision for its generated text: the reused
    // stored reply may carry a different decision of its own. A takeover that
    // replaced the entry in the meantime keeps its decision.
    restoreReplyDecision(
      context.sessionId,
      idempotencyKey,
      priorDecision,
      optimisticDecision,
    );
  }
  const candidate = idempotencyKey
    ? await store.findCandidateByKey(context.sessionId, idempotencyKey)
    : null;
  const replayed = candidate
    ? await replayStoredReply(context, store, candidate, idempotencyKey, sessionTurnToken)
    : null;
  if (replayed) return replayed;
  return {
    messages: await store.messages(context.sessionId),
    endCall: context.status === "completed",
    created: false,
    audioBase64: null,
    audioMimeType: null,
    deferredInterviewerSequenceNumber: null,
  };
}

/**
 * A stored candidate turn may only be resumed when it is still the tail of the
 * transcript and its original assessment unit is still the open one. If a newer
 * turn has appended anything in the meantime, generating a reply now would
 * attach it to the wrong question/unit and leave the newer question unanswered.
 */
async function assertStoredCandidateResumable(
  store: RoomStore,
  sessionId: string,
  candidate: TranscriptEntry,
  activeUnitId: string | null,
): Promise<void> {
  const history = await store.messages(sessionId);
  const index = history.findIndex((m) => m.sequenceNumber === candidate.sequenceNumber);
  const isTail = index >= 0 && index === history.length - 1;
  const unitStillOpen = candidate.assessmentUnitId === activeUnitId;
  if (!isTail || !unitStillOpen) {
    throw new RoomError(
      "invalid_state",
      "That answer belongs to an earlier question and can no longer be answered. Send your latest answer instead.",
    );
  }
}

/**
 * The expected unit is read before the candidate insert; another writer can open
 * a new unit in between. Unit opening and the candidate insert both serialise on
 * the session row, so ordering is decidable from sequence numbers: the primary
 * question immediately BEFORE this answer identifies the unit it belongs to. If
 * that unit differs from the expected one, the interview had already moved on
 * when the answer was persisted. Questions stored AFTER the answer are not a
 * conflict (the answer legitimately preceded them), even when one of them has
 * since become the active unit; comparing against the active unit here would
 * wrongly discard an answer that a later question merely followed.
 */
async function candidateUnitWasSuperseded(
  store: RoomStore,
  sessionId: string,
  candidate: TranscriptEntry,
  expectedUnitId: string | null,
): Promise<boolean> {
  const history = await store.messages(sessionId);
  let latestPrimary: TranscriptEntry | null = null;
  for (const message of history) {
    if (message.messageKind !== "primary_question") continue;
    if (message.sequenceNumber >= candidate.sequenceNumber) continue;
    if (!latestPrimary || message.sequenceNumber > latestPrimary.sequenceNumber) {
      latestPrimary = message;
    }
  }
  if (!latestPrimary) return false;
  return (latestPrimary.assessmentUnitId ?? null) !== expectedUnitId;
}

/**
 * True when an interviewer primary question was stored after this candidate
 * row. A realtime interviewer line can open a newer unit while the typed reply
 * is being generated, leaving the candidate's answer attached to a unit the
 * interviewer has already moved past.
 */
async function hasNewerPrimaryQuestion(
  store: RoomStore,
  sessionId: string,
  candidateSequence: number,
): Promise<boolean> {
  const history = await store.messages(sessionId);
  return history.some(
    (message) =>
      message.messageKind === "primary_question" &&
      message.sequenceNumber > candidateSequence,
  );
}

/**
 * Resolves the custom-mode voice route and validates its wire before any new
 * write. Shared by candidate turns and the interviewer's opening turn.
 */
async function resolveRoomTtsRoute(
  context: RoomContext,
  deps: RoomDeps,
): Promise<ProviderRoute | null> {
  const voiceRequired = context.runtimeMode === "custom";
  const TTS_REQUIRED_MESSAGE =
    "Speech output is not configured for this interview. Set up a validated voice-output provider in AI configuration before answering.";
  if (voiceRequired && !deps.tts) throw new RoomError("tts_unavailable", TTS_REQUIRED_MESSAGE);
  if (!deps.tts) return null;
  const route = await deps.tts.resolveRoute(context.userId);
  if (!route && voiceRequired) throw new RoomError("tts_unavailable", TTS_REQUIRED_MESSAGE);
  if (route) {
    try {
      assertTtsWireSupported(route);
    } catch (error) {
      if (error instanceof TtsError) throw new RoomError("tts_unavailable", error.message);
      throw error;
    }
  }
  return route;
}

/** Runs one candidate turn and the interviewer's response, atomically in order. */
export async function runRoomTurn(
  token: string,
  input: unknown,
  deps: RoomDeps = {},
): Promise<RoomTurnResult> {
  let parsed: RoomTurnInput;
  try {
    parsed = z
      .object({
        contentText: z.string().trim().min(1).max(5000),
        idempotencyKey: z
          .string()
          .regex(IDEMPOTENCY_KEY_PATTERN)
          .optional(),
        expectedUnitId: z.string().uuid().nullable().optional(),
      })
      .strict()
      .parse(input);
  } catch (error) {
    throw new RoomError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid interview turn.",
    );
  }

  const store = deps.store ?? createDefaultRoomStore();
  const context = await store.context(token);
  if (!context) throw new RoomError("invitation_not_found", "This interview link is not available.");
  const finalized = context.status !== "scheduled" && context.status !== "active";
  // Finalized contexts replay a valid, non-revoked token's existing turn
  // (idempotent retry after e.g. a network drop at completion time); NEW work
  // is still rejected. The key uniquely identifies the retried turn.
  if (finalized) {
    if (
      parsed.idempotencyKey &&
      (await store.findCandidateByKey(context.sessionId, parsed.idempotencyKey))
    ) {
      return {
        messages: await store.messages(context.sessionId),
        endCall: true,
        created: false,
        audioBase64: null,
        audioMimeType: null,
        deferredInterviewerSequenceNumber: null,
      };
    }
    throw new RoomError("invalid_state", "This interview is not accepting turns.");
  }

  // Admit one NEW turn per interview at a time. The client releases its own
  // turn gate when a POST hits its deadline while this handler may still be
  // running; without this lease the later answer could append before the earlier
  // one and invert the transcript. The DB lease is authoritative across
  // processes; a live lease makes a second turn retryable (`turn_pending`) and
  // an expired one (a crashed turn) is taken over.
  const sessionClaim = await store.claimTurnLease(context.sessionId);
  if (sessionClaim === null) {
    throw new RoomError(
      "turn_pending",
      "Another answer is still being processed. Try again in a moment.",
    );
  }
  let claim: number | null = null;

  try {
    const existing = parsed.idempotencyKey
      ? await store.findCandidateByKey(context.sessionId, parsed.idempotencyKey)
      : null;

    // Claim this turn before generating. A concurrent request with the same key
    // must wait (retryable pending) instead of producing a duplicate reply.
    claim = parsed.idempotencyKey
      ? claimTurn(context.sessionId, parsed.idempotencyKey)
      : null;
    if (parsed.idempotencyKey && claim === null) {
      throw new RoomError(
        "turn_pending",
        "Another response for this answer is still being generated. Try again in a moment.",
      );
    }

    // A prior attempt may have persisted both the candidate message and the
    // interviewer reply before the response was lost. Recover that stored
    // transcript BEFORE the TTS pre-flight: in custom mode TTS is required for
    // NEW turns, but an already-generated reply must stay replayable even if
    // the TTS configuration was removed before the retry.
    if (existing) {
      const replayed = await replayStoredReply(
        context,
        store,
        existing,
        parsed.idempotencyKey,
        sessionClaim,
      );
      if (replayed) return replayed;
    }

    // Voice resolution and wire pre-flight happen BEFORE any NEW write
    // (fail closed, FR-PROVIDER-006); the replay above is read/completion
    // repair only. In custom mode TTS is REQUIRED: a missing route or an
    // unsupported wire rejects the turn with a typed, privacy-safe error and
    // persists no text-only reply.
    // Non-custom sessions keep the legacy optional-voice behaviour; their
    // voice is the native realtime agent's, not this typed route. Resolution
    // inside the claim scope lets a rejection release the claim immediately.
    const ttsRoute = await resolveRoomTtsRoute(context, deps);

    // Atomic admission BEFORE the candidate row is inserted: a concurrent
    // completion must win (no candidate row), and an already-active interview
    // must not have startedAt reset by this retry.
    let turnContext = context;
    if (context.status === "scheduled" || context.status === "active") {
      const admitted = await store.activate(context.sessionId);
      if (admitted === "rejected") {
        if (existing) {
          return {
            messages: await store.messages(context.sessionId),
            endCall: true,
            created: false,
            audioBase64: null,
            audioMimeType: null,
            deferredInterviewerSequenceNumber: null,
          };
        }
        throw new RoomError("invalid_state", "This interview is not accepting turns.");
      }
      // Details stay editable until the interview starts, so an edit can replace
      // the plan between the context read and activation. Reload after
      // activation (edits are blocked from here on) so this turn asks from the
      // final plan rather than persisting a question the owner already removed.
      turnContext = (await store.context(token)) ?? context;
    }

    // Renew ownership before the first write that carries this turn's content:
    // a lease taken over while voice/config resolved must not append a stale
    // candidate row, and a live turn keeps its lease across slow providers.
    await assertSessionTurn(store, context.sessionId, sessionClaim);
    const activeUnitId = await store.activeUnit(context.sessionId);
    // A fallback retry of an unseen key carries the unit it was captured in.
    // If the interview has moved on to another question, saving it would attach
    // the answer to the wrong assessment unit; reject before writing anything.
    // Stored keys replay above and keep their existing candidate row unchanged.
    if (
      existing === null &&
      parsed.expectedUnitId !== undefined &&
      activeUnitId !== parsed.expectedUnitId
    ) {
      throw new RoomError(
        "stale_answer",
        "That answer no longer belongs to the current question and was not saved.",
      );
    }
    // A keyless turn still needs an identity so a failed conditional write can
    // remove exactly the row this attempt inserted. The client-visible
    // idempotency semantics are unchanged: the generated key is never reused by
    // a later request, so a keyless retry still starts a new turn.
    const candidateKey = parsed.idempotencyKey ?? `room-${randomUUID()}`;
    const candidate = await store
      .appendCandidate(
        context.sessionId,
        parsed.contentText,
        candidateKey,
        activeUnitId,
        { turnToken: sessionClaim },
      )
      .catch((error: unknown) => {
        // The shared append path rejects a candidate row when completion won
        // the race; keep the room's stable invalid_state contract. A lost turn
        // lease means a newer turn owns the room.
        if (error instanceof InterviewError && error.code === "invalid_state") {
          throw new RoomError("invalid_state", error.message);
        }
        if (error instanceof TurnLeaseLostError) mapWriteConflict(error);
        throw error;
      });
    if (!candidate.created) {
      // A concurrent completion may have won the append race (the key was not
      // in the pre-claim snapshot). Reuse the same stored-reply recovery; when
      // no reply exists the previous attempt failed during generation, so
      // resume it and leave no candidate message dangling.
      const replayed = await replayStoredReply(
        context,
        store,
        candidate.entry,
        parsed.idempotencyKey,
        sessionClaim,
      );
      if (replayed) return replayed;
      // Only resume a stored answer that is still the latest message in its
      // original unit. A newer turn has superseded it otherwise, and a reply
      // generated now would attach to the wrong question.
      await assertStoredCandidateResumable(
        store,
        context.sessionId,
        candidate.entry,
        activeUnitId,
      );
    } else if (
      parsed.expectedUnitId !== undefined &&
      (await candidateUnitWasSuperseded(
        store,
        context.sessionId,
        candidate.entry,
        parsed.expectedUnitId,
      ))
    ) {
      // A unit opened between the pre-insert read and the locked insert. Remove
      // this attempt's candidate row (keyed or keyless) instead of leaving an
      // answer attached to a closed unit. The delete is fenced on this turn's
      // lease and preserves a candidate whose reply a takeover already stored:
      // a stale attempt must never delete an answered turn.
      try {
        await store.rollbackCandidate(context.sessionId, candidateKey, {
          unlessReplyKey: parsed.idempotencyKey
            ? replyIdempotencyKey(parsed.idempotencyKey)
            : undefined,
          turnToken: sessionClaim,
          candidateSequenceNumber: candidate.entry.sequenceNumber,
        });
      } catch (error) {
        mapWriteConflict(error);
      }
      throw new RoomError(
        "stale_answer",
        "That answer no longer belongs to the current question and was not saved.",
      );
    }

    return await completeTurn(turnContext, {
      store,
      deps,
      parsed,
      activeUnitId,
      created: candidate.created,
      // A resumed answer must run the same newer-question guards as a fresh
      // one; only THIS attempt's row may be rolled back if it is superseded.
      candidateSequenceNumber: candidate.entry.sequenceNumber,
      ttsRoute,
      sessionTurnToken: sessionClaim,
      candidateKey: candidate.created ? candidateKey : undefined,
    });
  } finally {
    if (parsed.idempotencyKey && claim !== null) {
      releaseTurnClaim(context.sessionId, parsed.idempotencyKey, claim);
    }
    // A release failure must not replace a committed response or the original
    // error this turn is already returning. The lease is bounded by its TTL, so
    // an unreleased lease becomes eligible for takeover and recovers on its own.
    try {
      await store.releaseTurnLease(context.sessionId, sessionClaim);
    } catch (error) {
      console.error("Failed to release the interview turn lease", error);
    }
  }
}

/** Single-process guard against duplicate opening turns for one session. */
const openingClaims = new Set<string>();

/**
 * Generates the interviewer's opening question for a token-scoped room so the
 * candidate never has to type first. Idempotent: if a primary question already
 * exists, the stored transcript is returned and no model call is made.
 *
 * The multi-instance claim is in-process for now (the same limitation as room
 * turn claims); a shared lease belongs to the FYP-23 hardening work.
 */
export async function runOpeningTurn(
  token: string,
  deps: RoomDeps = {},
): Promise<RoomTurnResult> {
  const store = deps.store ?? createDefaultRoomStore();
  const context = await store.context(token);
  if (!context) throw new RoomError("invitation_not_found", "This interview link is not available.");

  const history = await store.messages(context.sessionId);
  if (hasPrimaryQuestion(history)) {
    return {
      messages: history,
      endCall: false,
      created: false,
      audioBase64: null,
      audioMimeType: null,
      deferredInterviewerSequenceNumber: storedPrimaryQuestionSequence(history),
    };
  }
  if (context.status !== "scheduled" && context.status !== "active") {
    throw new RoomError("invalid_state", "This interview is not accepting turns.");
  }
  if (openingClaims.has(context.sessionId)) {
    throw new RoomError("turn_pending", "The interview is already starting. Try again in a moment.");
  }
  openingClaims.add(context.sessionId);
  try {
    const ttsRoute = await resolveRoomTtsRoute(context, deps);
    const admitted = await store.activate(context.sessionId);
    if (admitted === "rejected") {
      throw new RoomError("invalid_state", "This interview is not accepting turns.");
    }
    // Re-check under the claim: a previous opening may have persisted while
    // this request was resolving voice/activation.
    const current = await store.messages(context.sessionId);
    if (hasPrimaryQuestion(current)) {
      return {
        messages: current,
        endCall: false,
        created: false,
        audioBase64: null,
        audioMimeType: null,
        deferredInterviewerSequenceNumber: storedPrimaryQuestionSequence(current),
      };
    }
    // Details stay editable until the interview starts, so an edit can replace
    // the plan between our first read and activation. Reload after activation
    // (edits are blocked from here on) and take the opening from the final plan.
    const finalContext = (await store.context(token)) ?? context;
    const firstPlanned = finalContext.plannedQuestions?.[0];
    try {
      return await completeTurn(finalContext, {
        store,
        deps,
        // No candidate row exists for the opening; completeTurn only uses the
        // idempotency key for rollback on a failed primary-question write.
        parsed: { contentText: "", idempotencyKey: undefined },
        activeUnitId: null,
        created: false,
        isOpening: true,
        ttsRoute,
        // The fixed first question needs no model call: greet deterministically
        // and ask the exact confirmed question.
        plannedPrimaryText: firstPlanned
          ? interviewOpening({
              jobRole: finalContext.jobRole,
              evaluationMode: finalContext.evaluationMode,
              firstQuestion: firstPlanned,
            })
          : undefined,
      });
    } catch (error) {
      // A concurrent typed turn can store the first question after our re-check.
      // The store's conditional append rejects the duplicate; return the stored
      // opening instead of persisting a second copy.
      if (!(error instanceof UnitConflictError)) throw error;
      const stored = await store.messages(finalContext.sessionId);
      if (!hasPrimaryQuestion(stored)) throw error;
      return {
        messages: stored,
        endCall: false,
        created: false,
        audioBase64: null,
        audioMimeType: null,
        deferredInterviewerSequenceNumber: storedPrimaryQuestionSequence(stored),
      };
    }
  } finally {
    openingClaims.delete(context.sessionId);
  }
}

/**
 * Shared tail of a room turn: builds history, runs the interviewer LLM,
 * opens/closes assessment units, appends the reply and completes the session.
 * On an openUnit conflict the losing turn's candidate message is rolled back
 * so a persisted candidate message is never left without a reply.
 */
async function completeTurn(
  context: RoomContext,
  parts: {
    store: RoomStore;
    deps: RoomDeps;
    parsed: RoomTurnInput;
    activeUnitId: string | null;
    created: boolean;
    ttsRoute: ProviderRoute | null;
    /** Exact opening text; when set, no model call is made. */
    plannedPrimaryText?: string;
    /** True for the opening turn, which may only persist the first question. */
    isOpening?: boolean;
    /** Session-turn token for NEW typed turns; absent for the opening turn. */
    sessionTurnToken?: string;
    /**
     * Sequence number of the candidate row this turn is answering, whether it
     * inserted the row now or resumed one from an earlier attempt. Used to
     * detect an interviewer question that opens a newer unit while the reply is
     * still being generated.
     */
    candidateSequenceNumber?: number;
    /**
     * Identity of the candidate row THIS attempt inserted. Absent for the
     * opening turn and for a resumed row from an earlier attempt, so a
     * superseded resumed answer is retained for retry instead of deleting
     * another attempt's row.
     */
    candidateKey?: string;
  },
): Promise<RoomTurnResult> {
  const { store, deps, parsed, activeUnitId, created, ttsRoute } = parts;
  const history = await store.messages(context.sessionId);
  const primaryCount = history.filter((message) => message.messageKind === "primary_question").length;
  // The opening may only persist the first question into a still-empty history.
  // A typed turn can store Q1 after the opening's last transcript check but
  // before this read; return that stored opening instead of duplicating it.
  // This applies to every opening, including one with no planned first question.
  if (parts.isOpening && primaryCount > 0) {
    return {
      messages: history,
      endCall: false,
      created: false,
      audioBase64: null,
      audioMimeType: null,
      deferredInterviewerSequenceNumber: storedPrimaryQuestionSequence(history),
    };
  }
  const planned = context.plannedQuestions ?? [];
  const nextPlanned = primaryCount < planned.length ? planned[primaryCount] : null;

  let output: RoomLlmOutput;
  if (parts.plannedPrimaryText) {
    output = {
      interviewerText: parts.plannedPrimaryText,
      messageKind: "primary_question",
      endCall: false,
    };
  } else {
    // RULE: the selected runtime governs which interviewer pipeline runs, but a
    // typed turn is a COMPOSED capability: its LLM (and the TTS that speaks the
    // reply, resolved by resolveRoomTtsRoute) is separate from the session mode.
    // Realtime provider rows need not carry llm/tts, so scoping these lookups to
    // "realtime" makes an ordinary typed answer unsendable in a realtime
    // session. Resolve them mode-agnostically instead: ignoreActiveMode +
    // requireValidated selects whichever enabled row actually serves the
    // capability, and only when that row's credential is proven. The selected
    // runtime still decides the pipeline; the composed LLM is never an
    // unvalidated credential and never a silent substitution.
    // ASR deliberately stays session-mode-scoped: a realtime session never
    // uses it.
    const route = await (deps.resolveRoute ?? (async (userId: string) => {
      const resolved = await resolveForOutboundCall(userId, "llm", {
        ignoreActiveMode: true,
        requireValidated: true,
      });
      return {
        providerName: resolved.providerName,
        providerType: resolved.providerType,
        baseUrl: resolved.baseUrl,
        modelId: resolved.modelId,
        apiKey: resolved.apiKey,
      } satisfies ProviderRoute;
    }))(context.userId);
    const generate = deps.generate ?? generateStructured;
    output = roomLlmOutputSchema.parse(
      await generate(route, {
        schema: roomLlmOutputSchema,
        instructions: roomInstructions(context, primaryCount),
        prompt: history
          .map((message) => `${message.speakerType}(${message.messageKind}): ${message.contentText}`)
          .join("\n"),
      }),
    );
  }

  let unitId = activeUnitId;
  // Runtime-batch kind mapping plus our rollback guarantees, combined.
  let persistedKind: "primary_question" | "follow_up_question" | "acknowledgement" =
    output.messageKind === "transition" ? "acknowledgement" : output.messageKind;
  // A follow-up the model marks terminal is a closing remark, not a question
  // the candidate can answer: store it as an acknowledgement so it is never
  // independently evaluated (FR-TRANSCRIPT-004) and a retry can recognise the
  // terminal decision.
  if (persistedKind === "follow_up_question" && output.endCall) {
    persistedKind = "acknowledgement";
  }
  // A follow-up needs an active unit to join; without one the question opens a
  // unit so no question ends up unassessable.
  if (persistedKind === "follow_up_question" && !unitId) persistedKind = "primary_question";
  const primaryLimit = primaryQuestionLimit(context);
  let interviewerText = output.interviewerText;
  let overBudgetPrimary = false;

  if (!parts.plannedPrimaryText && persistedKind === "primary_question") {
    if (nextPlanned) {
      // The confirmed plan is the only source of primary questions. Model text
      // is never reused, not even as a prefix: a short statement without a
      // question mark can itself be an unplanned assessment request.
      interviewerText = nextPlanned;
    } else if (planned.length > 0) {
      // The plan is exhausted: close gracefully instead of inventing a new
      // primary question or surfacing an internal room error.
      overBudgetPrimary = true;
      interviewerText = "Thank you for your time. That concludes the interview.";
      persistedKind = "acknowledgement";
    }
  }
  if (persistedKind === "primary_question" && primaryCount >= primaryLimit) {
    // No primary slot is left, even if the model marked the question terminal:
    // close with an acknowledgement instead of storing an unanswerable question.
    overBudgetPrimary = true;
    interviewerText = "Thank you for your time. That concludes the interview.";
    persistedKind = "acknowledgement";
  }

  // An opening exists to ask the candidate something. A legacy room without a
  // planned first question can otherwise accept a model "transition" (or a
  // terminal follow-up reclassified above) and close before asking anything.
  // Reject before any reply is stored or the room completes; the empty opening
  // remains retryable.
  if (parts.isOpening && persistedKind !== "primary_question") {
    throw new RoomError(
      "opening_unavailable",
      "The interviewer could not ask the first question. Try again.",
    );
  }

  const replyKey = parsed.idempotencyKey
    ? replyIdempotencyKey(parsed.idempotencyKey)
    : undefined;

  // Fix the terminal decision for THIS reply now: the question count at the
  // reply is immutable even if a later turn asks another question. A stored
  // primary question is always answerable, so it can never also complete the
  // session on the same turn; the next turn closes instead.
  const endCall =
    persistedKind === "primary_question"
      ? false
      : overBudgetPrimary ||
        output.endCall ||
        (primaryCount + 1 > primaryLimit && persistedKind !== "follow_up_question");

  // A native-realtime interviewer line can open a newer assessment unit while
  // this reply is still being generated. The candidate row then belongs to a
  // unit the interviewer has already moved past: storing a follow-up there
  // would attach it to the closed unit, and a terminal acknowledgement would
  // complete the interview with the newer question unanswered. Reject through
  // the candidate rollback path so the retry answers the current question.
  const newerPrimaryQuestion =
    parts.candidateSequenceNumber !== undefined &&
    (await hasNewerPrimaryQuestion(
      store,
      context.sessionId,
      parts.candidateSequenceNumber,
    ));
  // The transcript read is a suspension point: re-check ownership on BOTH
  // outcomes. A lease taken over while the read ran must not append a reply,
  // even when it found no newer question.
  if (parts.sessionTurnToken !== undefined) {
    await assertSessionTurn(store, context.sessionId, parts.sessionTurnToken);
  }
  if (newerPrimaryQuestion) {
    if (parts.candidateKey !== undefined) {
      const rolledBack = await rollbackCandidateOrConflict(
        store,
        context.sessionId,
        parts.candidateKey,
        {
          unlessReplyKey: replyKey,
          turnToken: parts.sessionTurnToken,
          candidateSequenceNumber: parts.candidateSequenceNumber,
        },
      );
      if (!rolledBack) {
        // A reply landed for this candidate before the rollback: preserve the
        // answered turn and replay the stored reply instead of deleting it.
        const storedCandidate = await store.findCandidateByKey(
          context.sessionId,
          parts.candidateKey,
        );
        if (storedCandidate) {
          const replayed = await replayStoredReply(
            context,
            store,
            storedCandidate,
            parsed.idempotencyKey,
            parts.sessionTurnToken,
          );
          if (replayed) return replayed;
        }
      }
    }
    throw new RoomError(
      "invalid_state",
      "The interview moved to a new question before your answer could be processed. Send your answer for the current question again.",
    );
  }

  // Record the decision BEFORE the reply write. If the process stops between the
  // write and completion, a retry that finds the stored reply still knows it was
  // terminal instead of recomputing from the now-current transcript. The exact
  // reply is part of the record so a different interviewer message that lands
  // after the candidate row can never inherit this decision. The previous value
  // is restored if the append turns out to have reused another writer's reply.
  const priorDecision = parsed.idempotencyKey
    ? storedReplyDecision(context.sessionId, parsed.idempotencyKey)
    : null;
  if (parsed.idempotencyKey) {
    recordReplyDecision(context.sessionId, parsed.idempotencyKey, endCall, {
      contentText: interviewerText,
      messageKind: persistedKind,
    });
  }
  // The exact optimistic entry this turn wrote. A reuse may only restore the
  // prior value while this entry is still current; a takeover's decision wins.
  const optimisticDecision = parsed.idempotencyKey
    ? storedReplyDecision(context.sessionId, parsed.idempotencyKey)
    : null;

  // Sequence number of the reply THIS turn stored. It identifies the exact row
  // the client may stream for deferred audio; a reused reply returns early.
  let replySequenceNumber: number | null = null;

  // A conflict can also mean another instance saved this turn's reply while the
  // unit it answered was closing. In that case the stored reply is the truth:
  // replay it and keep the candidate row instead of rolling back an answer that
  // already has a response.
  const replayIfReplyStored = async (): Promise<RoomTurnResult | null> => {
    if (!replyKey) return null;
    const stored = await store.findReplyByKey(
      context.sessionId,
      replyKey,
      parts.candidateSequenceNumber,
    );
    if (!stored) return null;
    return replayReusedReply(
      context,
      store,
      parsed.idempotencyKey,
      parts.sessionTurnToken,
      priorDecision,
      optimisticDecision,
    );
  };

  if (persistedKind === "primary_question") {
    // One locked write (appendInterviewerWithNewUnit): a concurrent realtime
    // line cannot close the unit between opening it and attaching the question,
    // and the write is conditional on the primary-question count this turn
    // generated from, so no two turns can persist the same planned question.
    // An opening turn always binds to zero: it may only store the first question.
    try {
      const appended = await store.appendInterviewerWithNewUnit(
        context.sessionId,
        interviewerText,
        parts.isOpening ? 0 : primaryCount,
        replyKey,
        {
          turnToken: parts.sessionTurnToken,
          candidateIdempotencyKey: parts.candidateKey ?? parsed.idempotencyKey,
          terminalDecision: endCall,
        },
      );
      // Another instance already stored this turn's reply under the same key.
      // Replay that row and its decision instead of our unsaved text.
      if (!appended.created) {
        return replayReusedReply(
          context,
          store,
          parsed.idempotencyKey,
          parts.sessionTurnToken,
          priorDecision,
          optimisticDecision,
        );
      }
      unitId = appended.entry.assessmentUnitId;
      replySequenceNumber = appended.entry.sequenceNumber;
    } catch (error) {
      // A completion that won the session-row lock must keep the room's stable
      // invalid_state contract, just like the candidate append path.
      if (error instanceof InterviewError && error.code === "invalid_state") {
        throw new RoomError("invalid_state", error.message);
      }
      if (error instanceof TurnLeaseLostError || error instanceof CandidateRolledBackError) {
        mapWriteConflict(error);
      }
      // A reply saved by another instance under this turn's key wins over the
      // conflict, even when the unit it answered has since closed.
      if (error instanceof UnitConflictError) {
        const replayed = await replayIfReplyStored();
        if (replayed) return replayed;
      }
      // Only a lost race for the observed state (unit number or primary-question
      // slot) is a concurrency conflict. Other failures propagate untouched and
      // must NOT roll the candidate row back. The cleanup uses the identity of
      // the row this turn inserted, so keyless turns are cleaned up too.
      if (!(error instanceof UnitConflictError)) throw error;
      if (parts.candidateKey === undefined) {
        // The opening path handles this conflict by returning the stored first
        // question. A typed/resumed turn has no row to roll back, so expose the
        // stable invalid_state contract instead of leaking a 500.
        if (parts.isOpening) throw error;
        throw new RoomError(
          "invalid_state",
          "Another response was processed at the same moment. Send your answer again.",
        );
      }
      const rolledBack = await rollbackCandidateOrConflict(
        store,
        context.sessionId,
        parts.candidateKey,
        {
          unlessReplyKey: replyKey,
          turnToken: parts.sessionTurnToken,
          candidateSequenceNumber: parts.candidateSequenceNumber,
        },
      );
      if (!rolledBack) {
        // A reply landed under this turn's key between the lookup above and the
        // delete. The locked rollback preserved the answered candidate; replay
        // the stored reply instead of discarding the turn.
        const replayed = await replayIfReplyStored();
        if (replayed) return replayed;
        throw error;
      }
      throw new RoomError(
        "invalid_state",
        "Another response was processed at the same moment. Send your answer again.",
      );
    }
  } else {
    if (persistedKind === "acknowledgement") unitId = null;
    let appended: { entry: TranscriptEntry; created: boolean };
    try {
      appended = await store.appendInterviewer(
        context.sessionId,
        interviewerText,
        persistedKind,
        unitId,
        replyKey,
        // The candidate's unit is validated under the same session-row lock as
        // the insert: a question that opened after this turn's transcript read
        // must not receive a follow-up for the unit it just closed.
        unitId ?? undefined,
        {
          turnToken: parts.sessionTurnToken,
          candidateIdempotencyKey: parts.candidateKey ?? parsed.idempotencyKey,
          terminalDecision: endCall,
        },
      );
    } catch (error) {
      if (error instanceof InterviewError && error.code === "invalid_state") {
        throw new RoomError("invalid_state", error.message);
      }
      if (error instanceof TurnLeaseLostError || error instanceof CandidateRolledBackError) {
        mapWriteConflict(error);
      }
      // The follow-up may have been saved by another instance just before the
      // unit closed. Replay that stored reply and retain the candidate instead
      // of deleting an answer that already has a response.
      if (error instanceof UnitConflictError) {
        const replayed = await replayIfReplyStored();
        if (replayed) return replayed;
      }
      if (!(error instanceof UnitConflictError)) throw error;
      if (parts.candidateKey === undefined) {
        throw new RoomError(
          "invalid_state",
          "The interview moved to a new question before your answer could be processed. Send your answer for the current question again.",
        );
      }
      const rolledBack = await rollbackCandidateOrConflict(
        store,
        context.sessionId,
        parts.candidateKey,
        {
          unlessReplyKey: replyKey,
          turnToken: parts.sessionTurnToken,
          candidateSequenceNumber: parts.candidateSequenceNumber,
        },
      );
      if (!rolledBack) {
        // The reply was stored after the lookup above: keep the answer and
        // replay the reply instead of deleting a completed turn.
        const replayed = await replayIfReplyStored();
        if (replayed) return replayed;
        throw error;
      }
      throw new RoomError(
        "invalid_state",
        "The interview moved to a new question before your answer could be processed. Send your answer for the current question again.",
      );
    }
    if (!appended.created) {
      return replayReusedReply(
        context,
        store,
        parsed.idempotencyKey,
        parts.sessionTurnToken,
        priorDecision,
        optimisticDecision,
      );
    }
    replySequenceNumber = appended.entry.sequenceNumber;
  }

  // The wire was pre-checked above (and is mandatory in custom mode). Once a
  // valid route exists, a transport/provider failure at synthesis time still
  // does not block the persisted transcript; the exact wire MIME type is
  // propagated unchanged when audio is produced.
  let audioBase64: string | null = null;
  let audioMimeType: string | null = null;
  const deferFishTts = deps.deferTts === true && ttsRoute !== null && isFishAudio(ttsRoute);
  if (deps.tts && ttsRoute && !deferFishTts) {
    try {
      const audio = await deps.tts.synthesize(ttsRoute, interviewerText);
      audioBase64 = Buffer.from(audio.bytes).toString("base64");
      audioMimeType = audio.mimeType;
    } catch (error) {
      if (error instanceof TtsError && error.code === "unsupported_provider") throw error;
      audioBase64 = null;
      audioMimeType = null;
    }
  }

  // The final planned question completes the interview once ANSWERED. A stale
  // turn whose lease was taken over during synthesis must not complete it, and
  // neither may a turn whose answer was superseded by a newer primary question
  // that opened while the acknowledgement was being synthesized.
  let completed = false;
  if (endCall) {
    if (parts.sessionTurnToken !== undefined) {
      await assertSessionTurn(store, context.sessionId, parts.sessionTurnToken);
    }
    // The newer-question check and the status write are ONE locked store
    // operation. A question committed by another instance after the transcript
    // read above can no longer slip between the check and completion, and the
    // stored turn token fences a stale turn out of completing at all.
    let outcome: RoomCompletion | void;
    try {
      outcome = await store.complete(
        context.sessionId,
        parts.candidateSequenceNumber !== undefined
          ? {
              afterCandidateSequence: parts.candidateSequenceNumber,
              turnToken: parts.sessionTurnToken,
            }
          : { turnToken: parts.sessionTurnToken },
      );
    } catch (error) {
      mapWriteConflict(error);
    }
    // Another request that completed the room first is still terminal for this
    // turn: the client must end the call instead of retrying a finished room.
    completed = outcome === "completed" || outcome === "already_completed";
  }
  if (endCall && !completed) {
    // A newer question superseded this acknowledgement, so the room did not
    // close. Its farewell audio no longer matches the transcript: return no
    // audio and let the client play the latest interviewer message instead.
    audioBase64 = null;
    audioMimeType = null;
  }
  // Read the response snapshot this turn actually returns ONCE. A later
  // question stored during synthesis or the completion write makes this reply
  // no longer the transcript tail: playing its inline audio (or naming it for
  // deferred playback) would speak an older question over the newer transcript
  // the client receives.
  const messages = await store.messages(context.sessionId);
  const replyIsTail =
    replySequenceNumber !== null &&
    messages.at(-1)?.sequenceNumber === replySequenceNumber;
  if (!replyIsTail) {
    audioBase64 = null;
    audioMimeType = null;
  }
  return {
    messages,
    endCall: endCall && completed,
    created,
    audioBase64,
    audioMimeType,
    // A rejected (superseded) closing acknowledgement has no farewell audio to
    // stream; every other stored reply may be streamed when audio is absent,
    // but only while it is still the tail of the transcript this response
    // returns.
    deferredInterviewerSequenceNumber:
      endCall && !completed ? null : replyIsTail ? replySequenceNumber : null,
  };
}
