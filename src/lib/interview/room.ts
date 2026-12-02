import { generateStructured, type StructuredOptions } from "@/lib/ai/llm";
import { assertTtsWireSupported, isFishAudio, TtsError, type SynthesizedSpeech } from "@/lib/ai/tts";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { UnitConflictError } from "@/lib/interview/unit-conflict";
import { resolveForOutboundCall } from "@/lib/providers/config";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import { InterviewError } from "./service";
import { DEFAULT_PRIMARY_QUESTIONS } from "./question-plan";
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
  /** Runtime chosen when the interview was created, used for mode-conflict errors. */
  runtimeMode?: string;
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
}

/** One finalized native-realtime line, as delivered by the room client. */
export interface RealtimeTranscriptMessage {
  speaker: "candidate" | "interviewer";
  contentText: string;
  /** Client-generated event id: repeated deliveries are idempotent. */
  clientId: string;
}

export interface RoomStore {
  context(token: string): Promise<RoomContext | null>;
  messages(sessionId: string): Promise<TranscriptEntry[]>;
  /** Finds an existing candidate message by idempotency key (replay path). */
  findCandidateByKey(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<TranscriptEntry | null>;
  activate(sessionId: string): Promise<"activated" | "already_active" | "rejected">;
  appendCandidate(
    sessionId: string,
    contentText: string,
    idempotencyKey: string | undefined,
    assessmentUnitId: string | null,
  ): Promise<{ entry: TranscriptEntry; created: boolean }>;
  appendInterviewer(
    sessionId: string,
    contentText: string,
    messageKind: string,
    assessmentUnitId: string | null,
  ): Promise<TranscriptEntry>;
  /** Opens the next unit and stores its first message in ONE locked transaction. */
  appendInterviewerWithNewUnit(
    sessionId: string,
    contentText: string,
  ): Promise<TranscriptEntry>;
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
  complete(sessionId: string): Promise<void>;
  /**
   * Deletes the candidate message identified by (session, idempotency key)
   * when its turn could not be completed (unit conflict). Returns whether a
   * row was removed, so the caller can reject instead of persisting an
   * unanswered candidate message.
   */
  rollbackCandidate(sessionId: string, idempotencyKey: string): Promise<boolean>;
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
}

export interface RoomTurnResult {
  messages: TranscriptEntry[];
  endCall: boolean;
  created: boolean;
  /** Bytes of the interviewer turn, base64 — null when no voice is configured. */
  audioBase64: string | null;
  /** Format of `audioBase64` (Gemini WAV, other wires MP3); null with no audio. */
  audioMimeType: string | null;
}

export type RoomErrorCode =
  | "invitation_not_found"
  | "invalid_state"
  | "invalid_input"
  | "turn_pending"
  | "tts_unavailable";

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
    "Ask short, focused questions and never invent facts about the candidate.",
    primaryCount === 0
      ? "This is the first turn. Greet the candidate in one short sentence, mention the evaluation mode, then ask the first interview question. Do not wait for the candidate to speak first."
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
    "This is a mock interview: interview the candidate about the target role, not a real hiring decision.",
    "Ask short, focused questions one at a time and never invent facts about the candidate.",
    planned.length > 0
      ? `Ask exactly these ${planned.length} primary questions in order, one at a time, without inventing or replacing them: ${planned.map((question, index) => `${index + 1}. ${question}`).join(" ")} Use follow-up questions only to clarify the candidate's last answer. Close the interview briefly once you have asked them all.`
      : `Ask at most ${primaryQuestionLimit(context)} main questions in total. Close the interview briefly once you have asked them.`,
  ].join(" ");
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
): Promise<RoomTurnResult | null> {
  const history = await store.messages(context.sessionId);
  const index = history.findIndex((m) => m.sequenceNumber === candidate.sequenceNumber);
  const next = index >= 0 ? history[index + 1] : undefined;
  if (!next || next.speakerType !== "interviewer") return null;

  // Use the original turn's completion decision, not the total question count:
  // a retry that only asked the final question stays open, while a retry of a
  // turn that finished the interview stays completed even if the completion
  // write failed after the closing reply persisted.
  const primaryCount = history.filter(
    (message) => message.messageKind === "primary_question",
  ).length;
  const closing =
    context.status === "completed" ||
    (primaryCount >= primaryQuestionLimit(context) && next.messageKind === "follow_up_question");
  if (closing) await store.complete(context.sessionId);
  return {
    messages: await store.messages(context.sessionId),
    endCall: closing,
    created: false,
    audioBase64: null,
    audioMimeType: null,
  };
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
      };
    }
    throw new RoomError("invalid_state", "This interview is not accepting turns.");
  }

  const existing = parsed.idempotencyKey
    ? await store.findCandidateByKey(context.sessionId, parsed.idempotencyKey)
    : null;

  // Claim this turn before generating. A concurrent request with the same key
  // must wait (retryable pending) instead of producing a duplicate reply.
  const claim = parsed.idempotencyKey
    ? claimTurn(context.sessionId, parsed.idempotencyKey)
    : null;
  if (parsed.idempotencyKey && claim === null) {
    throw new RoomError(
      "turn_pending",
      "Another response for this answer is still being generated. Try again in a moment.",
    );
  }

  try {
    // A prior attempt may have persisted both the candidate message and the
    // interviewer reply before the response was lost. Recover that stored
    // transcript BEFORE the TTS pre-flight: in custom mode TTS is required for
    // NEW turns, but an already-generated reply must stay replayable even if
    // the TTS configuration was removed before the retry.
    if (existing) {
      const replayed = await replayStoredReply(context, store, existing);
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
      };
        }
        throw new RoomError("invalid_state", "This interview is not accepting turns.");
      }
    }

    const activeUnitId = await store.activeUnit(context.sessionId);
    const candidate = await store
      .appendCandidate(
        context.sessionId,
        parsed.contentText,
        parsed.idempotencyKey,
        activeUnitId,
      )
      .catch((error: unknown) => {
        // The shared append path rejects a candidate row when completion won
        // the race; keep the room's stable invalid_state contract.
        if (error instanceof InterviewError && error.code === "invalid_state") {
          throw new RoomError("invalid_state", error.message);
        }
        throw error;
      });
    if (!candidate.created) {
      // A concurrent completion may have won the append race (the key was not
      // in the pre-claim snapshot). Reuse the same stored-reply recovery; when
      // no reply exists the previous attempt failed during generation, so
      // resume it and leave no candidate message dangling.
      const replayed = await replayStoredReply(context, store, candidate.entry);
      if (replayed) return replayed;
    }

    return await completeTurn(context, {
      store,
      deps,
      parsed,
      activeUnitId,
      created: candidate.created,
      ttsRoute,
    });
  } finally {
    if (parsed.idempotencyKey && claim !== null) {
      releaseTurnClaim(context.sessionId, parsed.idempotencyKey, claim);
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
  const hasOpening = history.some(
    (message) => message.speakerType === "interviewer" && message.messageKind === "primary_question",
  );
  if (hasOpening) {
    return {
      messages: history,
      endCall: false,
      created: false,
      audioBase64: null,
      audioMimeType: null,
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
    if (
      current.some(
        (message) =>
          message.speakerType === "interviewer" && message.messageKind === "primary_question",
      )
    ) {
      return {
        messages: current,
        endCall: false,
        created: false,
        audioBase64: null,
        audioMimeType: null,
      };
    }
    const firstPlanned = context.plannedQuestions?.[0];
    return await completeTurn(context, {
      store,
      deps,
      // No candidate row exists for the opening; completeTurn only uses the
      // idempotency key for rollback on a failed primary-question write.
      parsed: { contentText: "", idempotencyKey: undefined },
      activeUnitId: null,
      created: false,
      ttsRoute,
      // The fixed first question needs no model call: greet deterministically
      // and ask the exact confirmed question.
      plannedPrimaryText: firstPlanned
        ? `Welcome to your ${context.jobRole} mock interview. We'll use ${context.evaluationMode} evaluation mode. ${firstPlanned}`
        : undefined,
    });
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
  },
): Promise<RoomTurnResult> {
  const { store, deps, parsed, activeUnitId, created, ttsRoute } = parts;
  const history = await store.messages(context.sessionId);
  const primaryCount = history.filter((message) => message.messageKind === "primary_question").length;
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
    const route = await (deps.resolveRoute ?? (async (userId: string) => {
      const resolved = await resolveForOutboundCall(userId, "llm");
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
  // A follow-up needs an active unit to join; without one the question opens a
  // unit so no question ends up unassessable.
  if (persistedKind === "follow_up_question" && !unitId) persistedKind = "primary_question";
  const primaryLimit = primaryQuestionLimit(context);
  let interviewerText = output.interviewerText;
  let overBudgetPrimary = false;

  if (!parts.plannedPrimaryText && persistedKind === "primary_question") {
    if (nextPlanned) {
      // Keep a short transition from the model, but never its question text:
      // the confirmed plan is the only source of primary questions.
      const transition = output.interviewerText.trim();
      interviewerText =
        transition.length > 0 && transition.length <= 160 && !transition.includes("?")
          ? `${transition} ${nextPlanned}`
          : nextPlanned;
    } else if (planned.length > 0) {
      // The plan is exhausted: close gracefully instead of inventing a new
      // primary question or surfacing an internal room error.
      overBudgetPrimary = true;
      interviewerText = "Thank you for your time. That concludes the interview.";
      persistedKind = "acknowledgement";
    }
  }
  if (persistedKind === "primary_question" && primaryCount >= primaryLimit && !output.endCall) {
    overBudgetPrimary = true;
    interviewerText = "Thank you for your time. That concludes the interview.";
    persistedKind = "acknowledgement";
  }

  if (persistedKind === "primary_question") {
    // One locked write (appendInterviewerWithNewUnit): a concurrent realtime
    // line cannot close the unit between opening it and attaching the question.
    try {
      const entry = await store.appendInterviewerWithNewUnit(
        context.sessionId,
        interviewerText,
      );
      unitId = entry.assessmentUnitId;
    } catch (error) {
      // A completion that won the session-row lock must keep the room's stable
      // invalid_state contract, just like the candidate append path.
      if (error instanceof InterviewError && error.code === "invalid_state") {
        throw new RoomError("invalid_state", error.message);
      }
      // Only a unit-number collision is a concurrency conflict. Other failures
      // propagate untouched and must NOT roll the candidate row back.
      if (!(error instanceof UnitConflictError) || !parsed.idempotencyKey) throw error;
      const rolledBack = await store.rollbackCandidate(context.sessionId, parsed.idempotencyKey);
      if (!rolledBack) throw error;
      throw new RoomError(
        "invalid_state",
        "Another response was processed at the same moment. Send your answer again.",
      );
    }
  } else {
    if (persistedKind === "acknowledgement") unitId = null;
    await store.appendInterviewer(
      context.sessionId,
      interviewerText,
      persistedKind,
      unitId,
    );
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

  // The final planned question completes the interview once ANSWERED: when
  // the model asks the last primary and endCall arrives with that answer's
  // turn, both the reply and the completion land atomically here.
  const endCall = overBudgetPrimary || output.endCall || primaryCount + 1 > primaryLimit;
  if (endCall) await store.complete(context.sessionId);
  return {
    messages: await store.messages(context.sessionId),
    endCall,
    created,
    audioBase64,
    audioMimeType,
  };
}
