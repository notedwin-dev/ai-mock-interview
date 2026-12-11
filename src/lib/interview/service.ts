import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  Prisma,
  type ConversationMessage,
  type InterviewCategory,
  type InterviewSession,
} from "@/generated/prisma/client";
import { db } from "@/lib/db";
// Combined: the runtime-batch route snapshot (runtime-mode selection) and our
// review fixes (idempotent creation, locked transcript appends) both stay.
import { listProviderConfigurations } from "@/lib/providers/config";
import { getPresetAdapter } from "@/lib/providers/registry";
import { selectRuntime } from "./runtime";
import {
  createInvitationToken,
  hashInvitationToken,
  invitationPath,
} from "./invitation-token";
import type {
  RealtimeTranscriptMessage,
  RoomStore,
  TranscriptEntry,
} from "./room";
import { findActiveSessionByToken, issueInvitation, type IssuedInvitation } from "./invitations";
import { generateQuestionPlanForUser, replaceQuestionPlan } from "./question-plan";
// Runtime-batch utterance classification: a realtime acknowledgement is never
// stored as an assessable question (FR-TRANSCRIPT-004).
import { classifyInterviewerUtterance } from "./realtime-transcript";
import {
  CandidateRolledBackError,
  TurnLeaseLostError,
  UnitConflictError,
} from "./unit-conflict";
import { replyKeyLookupKeys } from "./reply-key";
import { loadCandidateContext } from "@/lib/profile/context";
import { getObjectStore } from "@/lib/storage";
import {
  interviewSetupSchema,
  typedTurnSchema,
  type InterviewSetupInput,
  type RuntimeMode,
  type TypedTurnInput,
} from "./validation";

/**
 * Minimal typed-interview path (backlog slice 7; M1 exit evidence):
 * session creation from the candidate's saved setup (FR-SETUP-001..005),
 * explicit start/finish lifecycle (FR-INTERVIEW-001/011) and typed turn
 * submission persisted chronologically as the transcript (FR-INTERVIEW-004).
 *
 * The AI interviewer itself (question generation, follow-ups,
 * acknowledgements) is M2 (backlog slices 9-10) — this module owns the data
 * path those features hang off: snapshot columns, sequence numbering and
 * idempotent, retriable submissions (NFR-REL-002).
 */

export type InterviewErrorCode =
  | "invalid_input"
  | "not_found"
  | "invalid_state"
  | "client_id_conflict"
  | "provider_route_missing";

export class InterviewError extends Error {
  readonly code: InterviewErrorCode;

  constructor(code: InterviewErrorCode, message: string) {
    super(message);
    this.name = "InterviewError";
    this.code = code;
  }
}

/**
 * Prompt provenance label for sessions created before the interviewer
 * prompt registry exists (M2). Engineering placeholder — flagged in the
 * slice report; the column is NOT NULL in schema v0.4.
 */
export const INTERVIEWER_PROMPT_VERSION = "v0-typed-slice";

/**
 * A turn's DB lease expires after this long without progress, so a crashed
 * turn can be taken over by a retry. `assertTurnLease` renews it while the
 * turn is alive, making the TTL a stall guard rather than a total time limit.
 */
export const TURN_LEASE_TTL_MS = 120_000;

/**
 * The provider route captured at creation time. Deliberately excludes the
 * API key: credentials stay write-only and are decrypted only immediately
 * before an outbound call (ADR-0005, NFR-SEC-003).
 */
export interface ProviderRouteSnapshot {
  // Both runtimes are snapshotted at creation (ADR-006): exactly one is active.
  capability: "llm" | "realtime";
  providerName: string;
  providerType: string;
  baseUrl: string;
  modelId: string;
}

/** Creation returns the one-time shareable link alongside the key-free summary. */
export type CreatedInterview = SessionSummary & { invitation: IssuedInvitation };

export interface SessionSummary {
  sessionId: string;
  jobRole: string;
  jobDescription: string | null;
  experienceLevel: string | null;
  techStack: string[];
  questionCount: number | null;
  categoryId: string;
  categoryCodeSnapshot: string;
  categoryNameSnapshot: string;
  evaluationMode: string;
  runtimeMode: RuntimeMode;
  providerRouteSnapshot: ProviderRouteSnapshot;
  interviewerPromptVersion: string;
  status: string;
  scheduledAt: string | null;
  failureCode: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface TranscriptMessage {
  messageId: string;
  sequenceNumber: number;
  speakerType: string;
  messageKind: string;
  contentText: string;
  candidateInputMode: string | null;
}

export interface InterviewCategorySummary {
  categoryId: string;
  categoryCode: string;
  categoryName: string;
  description: string | null;
}

function toSessionSummary(
  session: InterviewSession,
  providerRouteSnapshot: ProviderRouteSnapshot,
): SessionSummary {
  return {
    sessionId: session.sessionId,
    jobRole: session.jobRole,
    jobDescription: session.jobDescription,
    experienceLevel: session.experienceLevel,
    techStack: Array.isArray(session.techStack)
      ? (session.techStack as unknown[]).filter((v): v is string => typeof v === "string")
      : [],
    questionCount: session.questionCount,
    categoryId: session.categoryId,
    categoryCodeSnapshot: session.categoryCodeSnapshot,
    categoryNameSnapshot: session.categoryNameSnapshot,
    evaluationMode: session.evaluationMode,
    runtimeMode: session.runtimeMode as RuntimeMode,
    providerRouteSnapshot,
    interviewerPromptVersion: session.interviewerPromptVersion,
    status: session.status,
    scheduledAt: session.scheduledAt?.toISOString() ?? null,
    failureCode: session.failureCode,
    createdAt: session.createdAt.toISOString(),
    startedAt: session.startedAt?.toISOString() ?? null,
    completedAt: session.completedAt?.toISOString() ?? null,
  };
}

function toMessageSummary(message: ConversationMessage): TranscriptMessage {
  return {
    messageId: message.messageId,
    sequenceNumber: message.sequenceNumber,
    speakerType: message.speakerType,
    messageKind: message.messageKind,
    contentText: message.contentText,
    candidateInputMode: message.candidateInputMode,
  };
}

/**
 * Active interview categories for the setup screen (FR-SETUP-003). Admin
 * category management is deferred (TT-7); the approved three categories are
 * seeded by migration.
 */
export async function listActiveInterviewCategories(): Promise<InterviewCategorySummary[]> {
  const rows = await db.interviewCategory.findMany({
    where: { isActive: true },
    orderBy: [{ displayOrder: "asc" }, { categoryName: "asc" }],
  });
  return rows.map((row) => ({
    categoryId: row.categoryId,
    categoryCode: row.categoryCode,
    categoryName: row.categoryName,
    description: row.description,
  }));
}

/** Ownership-checked session loader shared by scheduling and detail edits. */
export async function loadOwnedSession(
  userId: string,
  sessionId: string,
): Promise<InterviewSession> {
  let parsedId: string;
  try {
    parsedId = z.uuid().parse(sessionId);
  } catch {
    throw new InterviewError("not_found", "Interview session not found.");
  }
  const session = await db.interviewSession.findUnique({ where: { sessionId: parsedId } });
  if (!session || session.userId !== userId) {
    // Ownership scoping: foreign sessions look exactly like missing ones.
    throw new InterviewError("not_found", "Interview session not found.");
  }
  return session;
}

/**
 * Snapshots the ONE selected runtime (ADR-006): a native realtime agent or the
 * custom LLM pipeline. Kept from the runtime batch so a realtime-only candidate
 * can still create a session; no credential is decrypted here (ADR-0005).
 */
async function selectRouteSnapshot(
  userId: string,
  requestedMode: RuntimeMode,
): Promise<{ snapshot: ProviderRouteSnapshot; runtimeMode: RuntimeMode }> {
  const runtime = selectRuntime(
    await listProviderConfigurations(userId),
    requestedMode === "preset_realtime" ? "realtime" : "custom",
  );
  if (!runtime.ready || !runtime.row) {
    throw new InterviewError(
      "provider_route_missing",
      runtime.mode === "realtime"
        ? "The realtime agent configuration is not usable yet."
        : "Configure and validate all three interview capabilities (ASR, LLM and TTS) before starting an interview.",
    );
  }
  const row = runtime.row;
  const capability = runtime.mode === "realtime" ? "realtime" : "llm";
  const baseUrl =
    row.providerType === "custom"
      ? row.baseUrl
      : getPresetAdapter(row.providerName)?.defaultBaseUrl ?? null;
  if (!baseUrl) {
    throw new InterviewError(
      "provider_route_missing",
      "The selected provider has no usable endpoint.",
    );
  }
  return {
    snapshot: {
      capability,
      providerName: row.providerName,
      providerType: row.providerType,
      baseUrl,
      modelId: row.capabilities[capability]?.modelId ?? "",
    },
    // Keep the runtime the account actually selected: a mixed row must not
    // turn a custom-mode interview into a realtime one.
    runtimeMode: runtime.mode === "realtime" ? "preset_realtime" : "custom",
  };
}

/** Normalizes and validates a candidate-supplied creation idempotency key. */
function normalizeCreationKey(idempotencyKey?: string): string | null {
  const key = idempotencyKey?.trim() || null;
  if (key && (key.length > 100 || !/^[A-Za-z0-9._:-]+$/.test(key))) {
    throw new InterviewError("invalid_input", "Invalid creation idempotency key.");
  }
  return key;
}

/** True when a P2002 came from the (user, creation idempotency key) index. */
function isCreationKeyConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
    return false;
  }
  const target = JSON.stringify(error.meta ?? {});
  return (
    target.includes("creation_idempotency_key") ||
    target.includes("creationIdempotencyKey")
  );
}

/**
 * Loads the session that already owns (userId, key) and reissues its link.
 * The raw token is deliberately never stored, so a replay issues a fresh
 * capability for the SAME session instead of creating a duplicate.
 */
async function replayCreatedInterview(
  userId: string,
  key: string,
): Promise<CreatedInterview | null> {
  const existing = await db.interviewSession.findFirst({
    where: { userId, creationIdempotencyKey: key },
  });
  if (!existing) return null;
  const reissued = await issueInvitation(userId, existing.sessionId);
  return {
    ...toSessionSummary(existing, existing.providerRouteSnapshot as unknown as ProviderRouteSnapshot),
    invitation: reissued,
  };
}

/**
 * Replay lookup for callers that must decide whether a request would create a
 * new session before applying creation-only preconditions (the agent checks
 * category availability only for NEW sessions).
 */
export async function findExistingInterviewCreation(
  userId: string,
  idempotencyKey?: string,
): Promise<CreatedInterview | null> {
  const key = normalizeCreationKey(idempotencyKey);
  return key ? replayCreatedInterview(userId, key) : null;
}

/**
 * Creates a session from the candidate's setup (FR-SETUP-001..005,
 * FR-INTERVIEW-001). The category is snapshotted by value and the provider
 * route resolved up front: a session without a usable LLM route cannot be
 * interviewed in M2, so creation fails closed instead of deferring the
 * failure.
 */
export async function createInterviewSession(
  userId: string,
  input: unknown,
  idempotencyKey?: string,
  options: { withQuestionPlan?: boolean } = {},
): Promise<CreatedInterview> {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) {
    throw new InterviewError("invalid_input", "Invalid user id.");
  }

  let parsed: InterviewSetupInput;
  try {
    parsed = interviewSetupSchema.parse(input);
  } catch (error) {
    throw new InterviewError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid interview setup.",
    );
  }

  // Idempotent creation: a retried "create" request returns the original
  // session (and a freshly issued link) instead of a duplicate. The raw token
  // is deliberately never stored, so a replay reissues it for the SAME session.
  const key = normalizeCreationKey(idempotencyKey);
  if (key) {
    const existing = await replayCreatedInterview(userId, key);
    if (existing) return existing;
  }

  const category: InterviewCategory | null = await db.interviewCategory.findUnique({
    where: { categoryId: parsed.categoryId },
  });
  if (!category || !category.isActive) {
    throw new InterviewError("invalid_input", "Select an active interview category.");
  }

  // Combine: the runtime snapshot (which runtime actually has a usable route)
  // wins over the candidate's requested mode, while idempotent creation and
  // the generation fields from both sides are preserved.
  const { snapshot: providerRouteSnapshot, runtimeMode } = await selectRouteSnapshot(
    userId,
    parsed.runtimeMode,
  );

  // The manual setup form is also a confirmation form: generate its fixed
  // primary-question set before the session row exists, so a provider failure
  // never leaves a half-created interview. The planner flow opts out here and
  // generates from the FINAL reviewed config in confirmGeneration().
  let plannedQuestions: string[] | null = null;
  if (options.withQuestionPlan) {
    try {
      plannedQuestions = await generateQuestionPlanForUser(userId, {
        jobRole: parsed.jobRole,
        jobDescription: parsed.jobDescription,
        experienceLevel: parsed.experienceLevel,
        techStack: parsed.techStack,
        questionCount: parsed.questionCount,
        evaluationMode: parsed.evaluationMode,
        category: category.categoryCode,
        categoryName: category.categoryName,
      }, runtimeMode === "preset_realtime" ? "realtime" : "custom");
    } catch {
      if (runtimeMode === "custom") {
        throw new InterviewError(
          "provider_route_missing",
          "The interview questions could not be generated. Check your AI configuration and try again.",
        );
      }
    }
  }

  // FR-SETUP-007/008: the interview is born scheduled/ready, with a
  // revocable link whose raw capability is never stored (only its hash).
  const invitationToken = createInvitationToken();
  let session: InterviewSession;
  try {
    session = await db.$transaction(async (tx) => {
      const created = await tx.interviewSession.create({
        data: {
          userId,
          jobRole: parsed.jobRole,
          jobDescription: parsed.jobDescription ?? null,
          experienceLevel: parsed.experienceLevel ?? null,
          techStack: parsed.techStack ? (parsed.techStack as unknown as Prisma.InputJsonValue) : undefined,
          questionCount: parsed.questionCount ?? null,
          categoryId: category.categoryId,
          categoryCodeSnapshot: category.categoryCode,
          categoryNameSnapshot: category.categoryName,
          evaluationMode: parsed.evaluationMode,
          runtimeMode,
          providerRouteSnapshot:
            providerRouteSnapshot as unknown as Prisma.InputJsonValue,
          interviewerPromptVersion: INTERVIEWER_PROMPT_VERSION,
          status: "scheduled",
          invitationTokenHash: hashInvitationToken(invitationToken),
          creationIdempotencyKey: key,
        },
      });
      if (plannedQuestions) {
        await replaceQuestionPlan(tx, created.sessionId, plannedQuestions);
      }
      return created;
    });
  } catch (error) {
    // A concurrent request with the same key won the partial unique index:
    // replay the winner instead of surfacing a spurious conflict. Any other
    // database failure propagates unchanged.
    if (isCreationKeyConflict(error) && key) {
      const winner = await replayCreatedInterview(userId, key);
      if (winner) return winner;
    }
    throw error;
  }
  return {
    ...toSessionSummary(session, providerRouteSnapshot),
    invitation: {
      token: invitationToken,
      path: invitationPath(invitationToken),
      status: session.status,
    },
  };
}

/**
 * Marks a scheduled session active (FR-INTERVIEW-001). kept separate from
 * creation so a runtime setup failure (M2) can land the session in
 * `failed` without ever having started. `created` is a legacy status retained
 * for sessions made before the default changed to `scheduled`.
 */
export async function startInterviewSession(
  userId: string,
  sessionId: string,
): Promise<SessionSummary> {
  const session = await loadOwnedSession(userId, sessionId);
  if (session.status !== "scheduled" && session.status !== "created") {
    throw new InterviewError("invalid_state", "Only a scheduled interview can be started.");
  }
  // Atomic lifecycle predicate: a concurrent completion/start cannot be
  // overwritten back to active, and a double-start cannot reset startedAt.
  const updated = await db.interviewSession.updateMany({
    where: { sessionId: session.sessionId, status: { in: ["scheduled", "created"] } },
    data: { status: "active", startedAt: new Date() },
  });
  if (updated.count === 0) {
    throw new InterviewError("invalid_state", "Only a scheduled interview can be started.");
  }
  const started = await db.interviewSession.findUniqueOrThrow({
    where: { sessionId: session.sessionId },
  });
  return toSessionSummary(
    started,
    started.providerRouteSnapshot as unknown as ProviderRouteSnapshot,
  );
}

/**
 * Ends an active interview (FR-INTERVIEW-011). The DB lifecycle CHECK
 * (completed_at ⇒ started_at) is mirrored: a created session cannot be
 * completed without having started.
 */
export async function endInterviewSession(
  userId: string,
  sessionId: string,
): Promise<SessionSummary> {
  const session = await loadOwnedSession(userId, sessionId);
  // FR-INTERVIEW-011: a repeated end request is idempotent — an already
  // completed interview returns its stored state instead of a second
  // completion event or an error.
  if (session.status === "completed") {
    return toSessionSummary(
      session,
      session.providerRouteSnapshot as unknown as ProviderRouteSnapshot,
    );
  }
  if (session.status !== "active") {
    throw new InterviewError("invalid_state", "Only an active interview can be ended.");
  }
  const ended = await db.interviewSession.update({
    where: { sessionId: session.sessionId },
    data: { status: "completed", completedAt: new Date() },
  });
  return toSessionSummary(
    ended,
    ended.providerRouteSnapshot as unknown as ProviderRouteSnapshot,
  );
}

/**
 * Shared message insertion with conflict handling (FR-TRANSCRIPT-001,
 * NFR-REL-002). Retried submissions with the same idempotency key return the
 * original message instead of duplicating it (the partial unique index on
 * (session_id, idempotency_key)); a sequence-number collision (concurrent
 * turns) is retried once against a fresh max before surfacing as a conflict.
 * Shared by the typed turn path (submitTypedTurn) and the token-scoped room
 * store so both stay safe under concurrent inserts.
 */
async function appendMessage(
  sessionId: string,
  data: {
    speakerType: string;
    messageKind: string;
    contentText: string;
    candidateInputMode?: string | null;
    idempotencyKey?: string | null;
    assessmentUnitId?: string | null;
    /** Persisted on interviewer replies so a replay survives a restart. */
    terminalDecision?: boolean | null;
  },
  options: {
    requireActiveSession?: boolean;
    /**
     * Under the same session-row lock as the insert, refuse the write unless
     * this assessment unit is still open. A deviating id means a newer question
     * took over while the caller was generating, so the reply must not attach
     * to the closed unit.
     */
    expectedOpenUnitId?: string;
    /**
     * Fences the write on the DB turn lease: the session's `turnToken` must
     * still match this turn's token, otherwise a newer turn has taken over.
     */
    turnToken?: string;
    /**
     * Candidate idempotency key this reply answers. Checked under the same lock
     * as the insert: a newer turn may have rolled the candidate back after this
     * turn read the transcript, and the reply must not resurrect it.
     */
    candidateIdempotencyKey?: string;
  } = {},
): Promise<{ message: ConversationMessage; created: boolean }> {
  if (data.idempotencyKey) {
    const existing = await db.conversationMessage.findFirst({
      where: {
        sessionId,
        // Exact key only. New writes always use the prefixed reply key; a bare
        // legacy digest is also a legal realtime clientId, so aliasing it here
        // would let a client-pre-written interviewer line block this write.
        idempotencyKey: data.idempotencyKey,
        speakerType: data.speakerType,
      },
    });
    if (existing) return { message: existing, created: false };
  }

  const insert = async (
    client: Pick<Prisma.TransactionClient, "conversationMessage">,
  ) => {
    const aggregate = await client.conversationMessage.aggregate({
      where: { sessionId },
      _max: { sequenceNumber: true },
    });
    return client.conversationMessage.create({
      data: {
        sessionId,
        sequenceNumber: (aggregate._max.sequenceNumber ?? 0) + 1,
        speakerType: data.speakerType,
        messageKind: data.messageKind,
        contentText: data.contentText,
        candidateInputMode: data.candidateInputMode ?? null,
        idempotencyKey: data.idempotencyKey ?? null,
        assessmentUnitId: data.assessmentUnitId ?? null,
        terminalDecision: data.terminalDecision ?? null,
      },
    });
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const needsLock =
        options.requireActiveSession === true ||
        options.expectedOpenUnitId !== undefined ||
        options.turnToken !== undefined ||
        options.candidateIdempotencyKey !== undefined;
      const outcome = needsLock
        ? await db.$transaction(async (tx) => {
            // Lock the parent session row so completion is ordered against this
            // insert: either the insert sees an active session and wins, or a
            // concurrent completion commits first and this is rejected without
            // writing a row.
            await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
            // Re-check the key under the lock BEFORE the status check: a reply
            // another instance saved under this key already answered the
            // candidate, even when a concurrent completion moved the session on
            // while this turn was generating. Returning it is the idempotent
            // outcome; rejecting it would discard a durably stored reply.
            if (data.idempotencyKey) {
              const existing = await tx.conversationMessage.findFirst({
                where: {
                  sessionId,
                  // Exact key only (see the pre-check above): legacy aliases
                  // must never make a client-written row this turn's reply.
                  idempotencyKey: data.idempotencyKey,
                  speakerType: data.speakerType,
                },
              });
              if (existing) return { message: existing, created: false as const };
            }
            if (options.turnToken !== undefined) {
              // A stale turn whose lease was taken over must not write into a
              // transcript that now belongs to the newer turn.
              const session = await tx.interviewSession.findUnique({
                where: { sessionId },
                select: { turnToken: true },
              });
              if (session?.turnToken !== options.turnToken) throw new TurnLeaseLostError();
            }
            if (options.requireActiveSession) {
              const session = await tx.interviewSession.findUnique({
                where: { sessionId },
                select: { status: true },
              });
              if (session?.status !== "active") {
                throw new InterviewError(
                  "invalid_state",
                  "This interview is not accepting turns.",
                );
              }
            }
            // An existing reply already answered the candidate, so returning it
            // also bypasses the expected-unit check — the unit may have closed
            // after that reply was stored.
            if (options.candidateIdempotencyKey !== undefined) {
              // The reply is a NEW row: the candidate it answers must still
              // exist. A newer turn may have rolled it back after this turn's
              // transcript read, and inserting the reply would orphan it.
              const candidate = await tx.conversationMessage.findFirst({
                where: {
                  sessionId,
                  idempotencyKey: options.candidateIdempotencyKey,
                  speakerType: "candidate",
                },
                select: { messageId: true },
              });
              if (!candidate) throw new CandidateRolledBackError();
            }
            if (options.expectedOpenUnitId !== undefined) {
              // Re-read the unit inside the lock: a realtime writer may have
              // committed the next question after the caller's transcript read.
              const unit = await tx.interviewAssessmentUnit.findFirst({
                where: {
                  assessmentUnitId: options.expectedOpenUnitId,
                  sessionId,
                  status: "open",
                },
                select: { assessmentUnitId: true },
              });
              if (!unit) throw new UnitConflictError();
            }
            return { message: await insert(tx), created: true as const };
          })
        : { message: await insert(db), created: true as const };
      return outcome;
    } catch (error) {
      const isDuplicate =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
      // The partial unique index on (session_id, idempotency_key) carries
      // "idempotency" in its name; sequence violations carry "sequence".
      const violation = JSON.stringify(
        error instanceof Error && "meta" in error ? (error as { meta?: unknown }).meta : "",
      );
      const duplicateIdempotency = isDuplicate && violation.includes("idempotency");
      if (duplicateIdempotency) {
        // A concurrent duplicate insert: return the winner instead of a 500.
        // Only a row of the same speaker is this write's idempotent outcome; a
        // same-key row from another speaker is a collision, never a replay.
        const existing = data.idempotencyKey
          ? await db.conversationMessage.findFirst({
              where: {
                sessionId,
                // Exact key only: the winner of THIS write used the same exact
                // key, so a legacy alias can only be a different row.
                idempotencyKey: data.idempotencyKey,
                speakerType: data.speakerType,
              },
            })
          : null;
        if (existing) return { message: existing, created: false };
      }
      const duplicateSequence = isDuplicate && violation.includes("sequence");
      if (attempt === 0 && duplicateSequence) {
        continue; // recompute max sequence after a concurrent insert
      }
      if (duplicateSequence) {
        throw new InterviewError(
          "invalid_state",
          "The response could not be ordered. Try again.",
        );
      }
      // Not a sequence collision (connection, other constraint, timeout): let
      // the database failure propagate as a genuine server error (review fix).
      throw error;
    }
  }
  throw new InterviewError("invalid_state", "The response could not be ordered. Try again.");
}

/**
 * Persists one typed candidate response (FR-INTERVIEW-004) on the shared
 * appendMessage conflict path.
 */
export async function submitTypedTurn(
  userId: string,
  sessionId: string,
  input: unknown,
): Promise<{ message: TranscriptMessage; created: boolean }> {
  const session = await loadOwnedSession(userId, sessionId);
  if (session.status !== "active") {
    throw new InterviewError(
      "invalid_state",
      session.status === "completed"
        ? "The interview has ended."
        : "Start the interview before submitting responses.",
    );
  }

  let parsed: TypedTurnInput;
  try {
    parsed = typedTurnSchema.parse(input);
  } catch (error) {
    throw new InterviewError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid interview turn.",
    );
  }

  const result = await appendMessage(
    session.sessionId,
    {
      speakerType: "candidate",
      messageKind: "candidate_response",
      contentText: parsed.contentText,
      candidateInputMode: parsed.inputMode,
      idempotencyKey: parsed.idempotencyKey ?? null,
    },
    { requireActiveSession: true },
  );
  return { message: toMessageSummary(result.message), created: result.created };
}

/**
 * Persistence for the token-scoped room (FR-INTERVIEW-004), sharing
 * appendMessage with the typed path. The token is resolved to the owning
 * session by invitations.findActiveSessionByToken — no account session.
 *
 * In-process serialisation of realtime transcript writes follows, one chain per
 * session. Finalized live lines arrive concurrently — a batch inserts them in
 * order — so sequence/unit allocation must not interleave: out-of-order
 * allocation would leave a sequence gap and replay the transcript unordered. A
 * writer queues behind the previous write of the SAME session; a failed write
 * still releases the next one immediately. The bounded P2002 retry below stays
 * as the cross-process safety net.
 */
const realtimeWriteChains = new Map<string, Promise<void>>();

function serializeRealtimeWrite<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
  const previous = realtimeWriteChains.get(sessionId) ?? Promise.resolve();
  const run = previous.then(write, write);
  // The chain link never rejects: the caller owns the result, the next writer
  // must not inherit this write's failure.
  realtimeWriteChains.set(sessionId, run.then(() => undefined, () => undefined));
  return run;
}

export function createRoomStore(): RoomStore {
  return {
    async context(token) {
      const session = await findActiveSessionByToken(token);
      if (!session) return null;
      const candidateContext = await loadCandidateContext(session.userId);
      return {
        sessionId: session.sessionId,
        userId: session.userId,
        candidateContext,
        jobRole: session.jobRole,
        jobDescription: session.jobDescription,
        experienceLevel: session.experienceLevel,
        techStack: Array.isArray(session.techStack)
          ? session.techStack.filter((value): value is string => typeof value === "string")
          : [],
        questionCount: session.questionCount,
        evaluationMode: session.evaluationMode,
        runtimeMode: session.runtimeMode,
        providerSnapshot: session.providerRouteSnapshot
          ? (session.providerRouteSnapshot as unknown as {
              providerName: string;
              providerType: string;
              modelId: string;
              capability: string;
            })
          : null,
        status: session.status,
        plannedQuestions: session.plannedQuestions.map((question) => question.questionText),
      };
    },

    async claimTurnLease(sessionId) {
      return db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        const session = await tx.interviewSession.findUnique({
          where: { sessionId },
          select: { turnToken: true, turnStartedAt: true },
        });
        if (!session) return null;
        // The DB clock is authoritative for BOTH the renewal timestamp and the
        // expiry check. Application clocks can skew between instances, which
        // would otherwise expire a live lease and allow a premature takeover.
        // `clock_timestamp()` is sampled AFTER the session-row lock above:
        // `now()` is transaction-start time, so a claim that queued behind a
        // long write would count the lock wait as elapsed lease time. Return
        // epoch milliseconds so the value is independent of the DB's display
        // timezone and the driver's timestamp parsing.
        const [clock] = await tx.$queryRaw<Array<{ now_ms: bigint }>>`
          SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
        `;
        const now = new Date(Number(clock.now_ms));
        // A live lease blocks the new turn; an expired one is taken over, which
        // is how a crashed turn stops fencing the session forever.
        if (
          session.turnToken &&
          session.turnStartedAt &&
          now.getTime() - session.turnStartedAt.getTime() < TURN_LEASE_TTL_MS
        ) {
          return null;
        }
        const token = randomUUID();
        await tx.interviewSession.update({
          where: { sessionId },
          data: { turnToken: token, turnStartedAt: now },
        });
        return token;
      });
    },

    async assertTurnLease(sessionId, token) {
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        const session = await tx.interviewSession.findUnique({
          where: { sessionId },
          select: { turnToken: true },
        });
        if (session?.turnToken !== token) throw new TurnLeaseLostError();
        // Renew on the same authoritative DB clock the expiry check uses, so
        // skew between application instances cannot shorten the 120-second TTL.
        // Sample `clock_timestamp()` after taking the lock: `now()` would be
        // the transaction-start time and include any wait for the row lock.
        const [clock] = await tx.$queryRaw<Array<{ now_ms: bigint }>>`
          SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
        `;
        await tx.interviewSession.update({
          where: { sessionId },
          data: { turnStartedAt: new Date(Number(clock.now_ms)) },
        });
      });
    },

    async releaseTurnLease(sessionId, token) {
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        // Only the current owner may clear the lease; a takeover's token wins.
        await tx.interviewSession.updateMany({
          where: { sessionId, turnToken: token },
          data: { turnToken: null, turnStartedAt: null },
        });
      });
    },

    async messages(sessionId) {
      const rows = await db.conversationMessage.findMany({
        where: { sessionId },
        orderBy: { sequenceNumber: "asc" },
        select: {
          sequenceNumber: true,
          speakerType: true,
          messageKind: true,
          contentText: true,
          assessmentUnitId: true,
          idempotencyKey: true,
          terminalDecision: true,
          captionItemId: true,
        },
      });
      return rows.map((message) => ({
        sequenceNumber: message.sequenceNumber,
        speakerType: message.speakerType,
        messageKind: message.messageKind,
        contentText: message.contentText,
        assessmentUnitId: message.assessmentUnitId,
        hasIdempotencyKey: message.idempotencyKey !== null,
        terminalDecision: message.terminalDecision,
        captionItemId: message.captionItemId,
      }));
    },

    async findCandidateByKey(sessionId, idempotencyKey) {
      const message = await db.conversationMessage.findFirst({
        where: { sessionId, idempotencyKey, speakerType: "candidate" },
        select: {
          sequenceNumber: true,
          speakerType: true,
          messageKind: true,
          contentText: true,
          assessmentUnitId: true,
        },
      });
      if (!message) return null;
      return {
        sequenceNumber: message.sequenceNumber,
        speakerType: message.speakerType,
        messageKind: message.messageKind,
        contentText: message.contentText,
        assessmentUnitId: message.assessmentUnitId,
        // Found BY its key, so the row is always keyed.
        hasIdempotencyKey: true,
      };
    },

    async findReplyByKey(sessionId, idempotencyKey, candidateSequenceNumber) {
      const rows = await db.conversationMessage.findMany({
        where: {
          sessionId,
          idempotencyKey: { in: replyKeyLookupKeys(idempotencyKey) },
          speakerType: "interviewer",
        },
        orderBy: { sequenceNumber: "asc" },
        select: {
          sequenceNumber: true,
          speakerType: true,
          messageKind: true,
          contentText: true,
          assessmentUnitId: true,
          terminalDecision: true,
          idempotencyKey: true,
        },
      });
      // New replies are written under the exact prefixed key, which client ids
      // cannot express. A bare legacy digest can, so trust it only when it is
      // the answer's immediate successor — the order the typed path wrote it.
      // This keeps pre-prefix replies replayable without letting a realtime
      // interviewer row be replayed as this turn's typed reply.
      const exact = rows.find((row) => row.idempotencyKey === idempotencyKey);
      const legacy = rows.find(
        (row) =>
          row.idempotencyKey !== idempotencyKey &&
          candidateSequenceNumber !== undefined &&
          row.sequenceNumber === candidateSequenceNumber + 1,
      );
      const message = exact ?? legacy;
      if (!message) return null;
      return {
        sequenceNumber: message.sequenceNumber,
        speakerType: message.speakerType,
        messageKind: message.messageKind,
        contentText: message.contentText,
        assessmentUnitId: message.assessmentUnitId,
        hasIdempotencyKey: true,
        terminalDecision: message.terminalDecision,
      };
    },

    async activate(sessionId) {
      // Atomic admission: only scheduled/created transitions to active, and the
      // startedAt timestamp is only written on the transition. An already-active
      // interview is a no-op (NOT a startedAt reset); a completed one is refused
      // before any candidate row can be inserted (review fix).
      const updated = await db.interviewSession.updateMany({
        where: { sessionId, status: { in: ["scheduled", "created"] } },
        data: { status: "active", startedAt: new Date() },
      });
      if (updated.count === 1) return "activated" as const;

      const current = await db.interviewSession.findUnique({
        where: { sessionId },
        select: { status: true },
      });
      if (!current) return "rejected" as const;
      return current.status === "active" ? ("already_active" as const) : ("rejected" as const);
    },

    async appendCandidate(sessionId, contentText, idempotencyKey, assessmentUnitId, options) {
      const result = await appendMessage(
        sessionId,
        {
          speakerType: "candidate",
          messageKind: "candidate_response",
          contentText,
          idempotencyKey: idempotencyKey ?? null,
          assessmentUnitId,
        },
        { requireActiveSession: true, turnToken: options?.turnToken },
      );
      return {
        entry: {
          sequenceNumber: result.message.sequenceNumber,
          speakerType: result.message.speakerType,
          messageKind: result.message.messageKind,
          contentText: result.message.contentText,
          assessmentUnitId: result.message.assessmentUnitId,
          hasIdempotencyKey: result.message.idempotencyKey !== null,
        },
        created: result.created,
      };
    },

    async appendInterviewer(
      sessionId,
      contentText,
      messageKind,
      assessmentUnitId,
      idempotencyKey,
      expectedOpenUnitId,
      options,
    ) {
      const result = await appendMessage(
        sessionId,
        {
          speakerType: "interviewer",
          messageKind,
          contentText,
          idempotencyKey: idempotencyKey ?? null,
          assessmentUnitId,
          terminalDecision: options?.terminalDecision ?? null,
        },
        {
          requireActiveSession: true,
          // A follow-up must still belong to the unit this turn answered. The
          // check and the insert share the session-row lock, so a realtime
          // question committed after the transcript read wins instead of
          // receiving a follow-up on the unit it just closed.
          expectedOpenUnitId: expectedOpenUnitId ?? undefined,
          turnToken: options?.turnToken,
          candidateIdempotencyKey: options?.candidateIdempotencyKey,
        },
      );
      return {
        entry: {
          sequenceNumber: result.message.sequenceNumber,
          speakerType: result.message.speakerType,
          messageKind: result.message.messageKind,
          contentText: result.message.contentText,
          assessmentUnitId: result.message.assessmentUnitId,
          hasIdempotencyKey: result.message.idempotencyKey !== null,
          terminalDecision: result.message.terminalDecision,
        },
        created: result.created,
      };
    },

    /** Opens the next assessment unit and stores its first question atomically. */
    async appendInterviewerWithNewUnit(
      sessionId,
      contentText,
      expectedPrimaryCount,
      idempotencyKey,
      options,
    ) {
      return db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        // A concurrent instance with the same retry key may already have stored
        // this reply. Return it instead of opening a second unit; the session
        // row lock makes this check and the insert one serialised operation.
        // This precedes the status check: the stored reply is still the
        // idempotent outcome when a completion landed before the recheck.
        if (idempotencyKey) {
          const existing = await tx.conversationMessage.findFirst({
            where: {
              sessionId,
              // Exact key only: a legacy bare digest is client-writable through
              // the realtime transcript route and must not satisfy this write.
              idempotencyKey,
              speakerType: "interviewer",
            },
            select: {
              sequenceNumber: true,
              speakerType: true,
              messageKind: true,
              contentText: true,
              assessmentUnitId: true,
              terminalDecision: true,
            },
          });
          if (existing) {
            return {
              entry: {
                sequenceNumber: existing.sequenceNumber,
                speakerType: existing.speakerType,
                messageKind: existing.messageKind,
                contentText: existing.contentText,
                assessmentUnitId: existing.assessmentUnitId,
                hasIdempotencyKey: true,
                terminalDecision: existing.terminalDecision,
              },
              created: false,
            };
          }
        }
        if (options?.turnToken !== undefined) {
          const session = await tx.interviewSession.findUnique({
            where: { sessionId },
            select: { turnToken: true },
          });
          if (session?.turnToken !== options.turnToken) throw new TurnLeaseLostError();
        }
        if (options?.candidateIdempotencyKey !== undefined) {
          // A NEW primary question may only answer a candidate row that still
          // exists; a newer turn may have rolled it back while this turn was
          // generating.
          const candidate = await tx.conversationMessage.findFirst({
            where: {
              sessionId,
              idempotencyKey: options.candidateIdempotencyKey,
              speakerType: "candidate",
            },
            select: { messageId: true },
          });
          if (!candidate) throw new CandidateRolledBackError();
        }
        // Re-check status under the same row lock as appendRealtimeMessage: a
        // completion that committed while the answer was generated must not
        // add a primary question or open a unit on a finished interview.
        const session = await tx.interviewSession.findUnique({
          where: { sessionId },
          select: { status: true },
        });
        if (session?.status !== "active") {
          throw new InterviewError("invalid_state", "This interview is not accepting turns.");
        }
        // The caller generated its reply from a snapshot of the primary-question
        // count. Re-check it under the lock: an opening and a typed turn (or two
        // concurrent turns) that both saw zero primaries must not both persist
        // the first planned question.
        if (expectedPrimaryCount !== undefined) {
          const storedPrimaryCount = await tx.conversationMessage.count({
            where: { sessionId, messageKind: "primary_question" },
          });
          if (storedPrimaryCount !== expectedPrimaryCount) throw new UnitConflictError();
        }
        await tx.interviewAssessmentUnit.updateMany({
          where: { sessionId, status: "open" },
          data: { status: "closed", closedAt: new Date() },
        });
        const maxUnit = await tx.interviewAssessmentUnit.aggregate({
          where: { sessionId },
          _max: { unitNumber: true },
        });
        const unit = await tx.interviewAssessmentUnit.create({
          data: { sessionId, unitNumber: (maxUnit._max.unitNumber ?? 0) + 1 },
          select: { assessmentUnitId: true },
        });
        const maxSeq = await tx.conversationMessage.aggregate({
          where: { sessionId },
          _max: { sequenceNumber: true },
        });
        const message = await tx.conversationMessage.create({
          data: {
            sessionId,
            sequenceNumber: (maxSeq._max.sequenceNumber ?? 0) + 1,
            speakerType: "interviewer",
            messageKind: "primary_question",
            contentText,
            idempotencyKey: idempotencyKey ?? null,
            assessmentUnitId: unit.assessmentUnitId,
            terminalDecision: options?.terminalDecision ?? null,
          },
        });
        return {
          entry: {
            sequenceNumber: message.sequenceNumber,
            speakerType: message.speakerType,
            messageKind: message.messageKind,
            contentText: message.contentText,
            assessmentUnitId: message.assessmentUnitId,
            hasIdempotencyKey: message.idempotencyKey !== null,
            terminalDecision: message.terminalDecision,
          },
          created: true,
        };
      });
    },

    /**
     * Appends one finalized native-realtime line, idempotent on the client id.
     * Both call shapes are supported: the object form used by the transcript
     * route and the positional form used by earlier callers/DB tests. A reused
     * id with different content/speaker is a visible conflict; interviewer text
     * is classified so an acknowledgement never becomes a primary question.
     * Admission is RUNNING-only and re-checked under the session row lock.
     */
    async appendRealtimeMessage(
      sessionId,
      messageOrSpeaker: RealtimeTranscriptMessage | "candidate" | "interviewer",
      positionalContent?: string,
      positionalClientId?: string,
    ) {
      const isPositional = typeof messageOrSpeaker === "string";
      const message: RealtimeTranscriptMessage = isPositional
        ? {
            speaker: messageOrSpeaker,
            contentText: positionalContent ?? "",
            clientId: positionalClientId ?? "",
          }
        : messageOrSpeaker;
      const { speaker, contentText, clientId, captionItemId } = message;
      // Content-aware classification is opt-in via the object form (the native
      // realtime wire); the positional form keeps its legacy unit semantics.
      const classifyKind = !isPositional;
      const toEntry = (message: {
        sequenceNumber: number;
        speakerType: string;
        messageKind: string;
        contentText: string;
        assessmentUnitId: string | null;
        captionItemId?: string | null;
      }): TranscriptEntry => ({
        sequenceNumber: message.sequenceNumber,
        speakerType: message.speakerType,
        messageKind: message.messageKind,
        contentText: message.contentText,
        assessmentUnitId: message.assessmentUnitId,
        hasIdempotencyKey: true,
        captionItemId: message.captionItemId ?? null,
      });

      // Finalized live lines arrive concurrently with each other and with the
      // typed path. Locking the parent session row serialises BOTH the sequence
      // allocation and the unit-number allocation for the whole write;
      // chaining writers per session keeps a delivered batch in order; and
      // the bounded retry re-reads the idempotency key and the max values when
      // a unique constraint is still lost to another writer — a finalized line
      // is never dropped on a sequence/unit collision.
      for (let attempt = 0; ; attempt++) {
        try {
          return await serializeRealtimeWrite(sessionId, () => db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
            const session = await tx.interviewSession.findUnique({
              where: { sessionId },
              select: { status: true },
            });
            if (session?.status !== "active") {
              // A completion that committed first wins: the finalized line is
              // rejected instead of landing on a finished transcript.
              throw new InterviewError("invalid_state", "This interview is not accepting turns.");
            }

            // A realtime candidate caption can be committed early (flushed
            // ahead of the reply it provoked) and later corrected by the
            // provider's final transcript. That correction carries the same
            // caption id with the FULL text: update the original row in
            // place — same sequence and assessment unit — instead of
            // inserting a suffix fragment or a second answer row.
            if (speaker === "candidate" && captionItemId) {
              const byCaption = await tx.conversationMessage.findFirst({
                where: { sessionId, captionItemId, speakerType: speaker },
                orderBy: { sequenceNumber: "asc" },
              });
              if (byCaption) {
                if (byCaption.contentText !== contentText) {
                  await tx.conversationMessage.update({
                    where: { messageId: byCaption.messageId },
                    data: { contentText },
                  });
                  byCaption.contentText = contentText;
                }
                return toEntry(byCaption);
              }
            }

            const existing = await tx.conversationMessage.findFirst({
              where: { sessionId, idempotencyKey: clientId },
            });
            if (existing) {
              // A replay must carry the SAME speaker and content. A document
              // reload can reuse a client id after the old answer was already
              // stored; silently returning that row would discard the new
              // answer. Refuse the collision so it is visible (409) instead.
              if (existing.speakerType !== speaker || existing.contentText !== contentText) {
                throw new InterviewError(
                  "client_id_conflict",
                  "A different message was already saved with this id. The transcript line was not saved.",
                );
              }
              return toEntry(existing);
            }

            const openUnit = await tx.interviewAssessmentUnit.findFirst({
              where: { sessionId, status: "open" },
              orderBy: { unitNumber: "desc" },
              select: { assessmentUnitId: true },
            });
            let messageKind: "candidate_response" | "primary_question" | "follow_up_question" | "acknowledgement";
            let assessmentUnitId: string | null = openUnit?.assessmentUnitId ?? null;
            if (speaker === "candidate") {
              messageKind = "candidate_response";
            } else {
              // Content-aware kind (runtime batch): a conversational reply is an
              // acknowledgement and joins no assessment unit; a follow-up joins
              // the open unit, and a new primary question opens a fresh one.
              const classified = classifyKind
                ? classifyInterviewerUtterance(contentText)
                : "primary_question";
              messageKind = classified === "follow_up_question" && !openUnit
                ? "primary_question"
                : classified;
              if (messageKind === "primary_question") {
                // A new assessment area closes the previous open unit first
                // (one-open-unit partial index), then opens the next numbered
                // one in the same locked transaction.
                await tx.interviewAssessmentUnit.updateMany({
                  where: { sessionId, status: "open" },
                  data: { status: "closed", closedAt: new Date() },
                });
                const maxUnit = await tx.interviewAssessmentUnit.aggregate({
                  where: { sessionId },
                  _max: { unitNumber: true },
                });
                // The unit and its first question are written in the same
                // transaction: a failed message insert rolls the unit back.
                const unit = await tx.interviewAssessmentUnit.create({
                  data: { sessionId, unitNumber: (maxUnit._max.unitNumber ?? 0) + 1 },
                  select: { assessmentUnitId: true },
                });
                assessmentUnitId = unit.assessmentUnitId;
              } else if (messageKind === "acknowledgement") {
                assessmentUnitId = null;
              }
            }

            const aggregate = await tx.conversationMessage.aggregate({
              where: { sessionId },
              _max: { sequenceNumber: true },
            });
            const message = await tx.conversationMessage.create({
              data: {
                sessionId,
                sequenceNumber: (aggregate._max.sequenceNumber ?? 0) + 1,
                speakerType: speaker,
                messageKind,
                contentText,
                idempotencyKey: clientId,
                assessmentUnitId,
                captionItemId: captionItemId ?? null,
              },
            });
            return toEntry(message);
          }));
        } catch (error) {
          const conflict =
            error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
          if (conflict && attempt < 2) continue;
          throw error;
        }
      }
    },

    async activeUnit(sessionId) {
      const unit = await db.interviewAssessmentUnit.findFirst({
        where: { sessionId, status: "open" },
        orderBy: { unitNumber: "desc" },
        select: { assessmentUnitId: true },
      });
      return unit?.assessmentUnitId ?? null;
    },

    async openUnit(sessionId, unitNumber) {
      try {
        // Legacy callers pin a number (DB test asserts the one-open-unit index);
        // new callers let the store allocate the next number atomically.
        let number = unitNumber;
        if (number === undefined) {
          const max = await db.interviewAssessmentUnit.aggregate({
            where: { sessionId },
            _max: { unitNumber: true },
          });
          number = (max._max.unitNumber ?? 0) + 1;
        }
        const unit = await db.interviewAssessmentUnit.create({
          data: { sessionId, unitNumber: number },
          select: { assessmentUnitId: true },
        });
        return unit.assessmentUnitId;
      } catch (error) {
        // Both unique indexes on this table are unit assignments: (session,
        // unit number) and the one-open-unit partial index. A P2002 from this
        // insert is a concurrency conflict; other failures propagate (review fix).
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        ) {
          throw new UnitConflictError();
        }
        throw error;
      }
    },

    async closeUnit(unitId) {
      await db.interviewAssessmentUnit.update({
        where: { assessmentUnitId: unitId },
        data: { status: "closed", closedAt: new Date() },
      });
    },

    async rollbackUnit(unitId) {
      await db.interviewAssessmentUnit.delete({ where: { assessmentUnitId: unitId } });
    },

    async complete(sessionId, options) {
      return db.$transaction(async (tx) => {
        // Take the same session-row lock as appendInterviewerWithNewUnit and
        // appendRealtimeMessage. A question committed by another instance can
        // no longer land between the newer-question check and this status write.
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        const session = await tx.interviewSession.findUnique({
          where: { sessionId },
          select: { status: true, turnToken: true },
        });
        // Distinguish another request's completion from every other inactive
        // state: a turn that loses to that completion is still terminal (the
        // client ends the call), while a failed/abandoned room is not.
        if (session?.status === "completed") return "already_completed" as const;
        if (session?.status !== "active") return "not_active" as const;
        // Completion is a write too: a stale turn whose lease was taken over
        // must not end an interview now owned by a newer turn.
        if (options?.turnToken !== undefined && session.turnToken !== options.turnToken) {
          throw new TurnLeaseLostError();
        }
        if (options?.afterCandidateSequence !== undefined) {
          const newerMessage = await tx.conversationMessage.findFirst({
            where: {
              sessionId,
              sequenceNumber: { gt: options.afterCandidateSequence },
              OR: [
                { messageKind: "primary_question" },
                { messageKind: "follow_up_question" },
                { speakerType: "candidate" },
              ],
            },
            select: { messageId: true },
          });
          // A newer question (primary or follow-up), or a newer answer from a
          // later turn, means the room has moved on: leave it active instead of
          // ending on a stale closing acknowledgement. A legitimate closing is
          // stored as an acknowledgement and does not block completion.
          if (newerMessage) return "superseded" as const;
        }
        await tx.interviewSession.update({
          where: { sessionId },
          data: { status: "completed", completedAt: new Date() },
        });
        return "completed" as const;
      });
    },

    async rollbackCandidate(sessionId, idempotencyKey, options) {
      return db.$transaction(async (tx) => {
        // Serialise with the reply write, which takes the same session-row lock.
        // The caller's earlier reply lookup can miss a reply that another
        // instance commits before this delete; under the lock the two are
        // ordered, so an existing reply always wins over the rollback.
        await tx.$queryRaw`SELECT session_id FROM interview_session WHERE session_id = ${sessionId}::uuid FOR UPDATE`;
        if (options?.turnToken !== undefined) {
          // Fence the delete on the DB turn lease inside the same locked
          // transaction as the reply check. A stale attempt whose lease was
          // taken over must not delete a candidate a newer turn now owns.
          const session = await tx.interviewSession.findUnique({
            where: { sessionId },
            select: { turnToken: true },
          });
          if (session?.turnToken !== options.turnToken) throw new TurnLeaseLostError();
        }
        if (options?.unlessReplyKey) {
          const rows = await tx.conversationMessage.findMany({
            where: {
              sessionId,
              // A pre-prefix reply lives under a bare digest, and deleting its
              // candidate would lose an already-answered turn. The realtime
              // transcript route refuses that exact client-id form (64 lowercase
              // hex), so no live client can create a row that blocks here; new
              // writes still match by their exact prefixed key.
              idempotencyKey: { in: replyKeyLookupKeys(options.unlessReplyKey) },
              speakerType: "interviewer",
            },
            select: { idempotencyKey: true, sequenceNumber: true },
          });
          // The exact key always identifies this turn's reply, but a bare
          // legacy digest is also a valid realtime client id: it is trusted
          // only as the candidate's immediate successor. A pre-candidate row
          // with that digest must never block deleting an unanswered candidate.
          const reply = rows.some(
            (row) =>
              row.idempotencyKey === options.unlessReplyKey ||
              (options.candidateSequenceNumber !== undefined &&
                row.sequenceNumber === options.candidateSequenceNumber + 1),
          );
          if (reply) return false;
        }
        const result = await tx.conversationMessage.deleteMany({
          where: { sessionId, idempotencyKey, speakerType: "candidate" },
        });
        return result.count > 0;
      });
    },
  };
}

/**
 * The candidate's chronological transcript plus the session it belongs to
 * (ownership-checked; FR-INTERVIEW data stays private to its owner until
 * evaluation/report access exists).
 */
export async function getOwnInterviewTranscript(
  userId: string,
  sessionId: string,
): Promise<{ session: SessionSummary; messages: TranscriptMessage[] }> {
  const session = await loadOwnedSession(userId, sessionId);
  const rows = await db.conversationMessage.findMany({
    where: { sessionId: session.sessionId },
    orderBy: { sequenceNumber: "asc" },
  });
  return {
    session: toSessionSummary(
      session,
      session.providerRouteSnapshot as unknown as ProviderRouteSnapshot,
    ),
    messages: rows.map(toMessageSummary),
  };
}

export async function deleteOwnInterview(userId: string, sessionId: string): Promise<void> {
  const session = await loadOwnedSession(userId, sessionId);
  const recordings = await db.mediaRecording.findMany({
    where: { sessionId: session.sessionId },
    select: { storageKey: true },
  });
  // Delete the media before the metadata row: if storage fails, the session
  // still references the recording and the owner can retry the deletion.
  // (The local store treats an already-missing key as success, so a retry is
  // safe after a partial failure.)
  const objectStore = getObjectStore();
  for (const recording of recordings) {
    await objectStore.deleteObject(recording.storageKey);
  }
  await db.interviewSession.delete({ where: { sessionId: session.sessionId } });
}
