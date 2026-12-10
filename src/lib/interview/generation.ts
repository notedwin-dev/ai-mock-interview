import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import type { InterviewGeneration } from "@/generated/prisma/client";
import { getLiveKitConfig } from "@/lib/livekit/env";
import { mintParticipantToken } from "./livekit-token";
import { getAppBaseUrl } from "./app-base-url";
import { dispatchGeneratorAgent } from "./livekit-dispatch";
import {
  agentConfigSchema,
  agentCreationInputSchema,
  createInterviewFromAgentConfig,
  type AgentConfig,
} from "./agent";
import type { CreatedInterview } from "./service";
import { candidateDisplayName } from "./candidate-name";
import { isGenerationOwnerCached, rememberGenerationOwner } from "./owner-cache";
import {
  mapAnswersToConfig,
  type MappedGenerationConfig,
} from "./generation-contract.mjs";
import {
  generateQuestionPlanForUser,
  replaceQuestionPlan,
} from "./question-plan";

/**
 * Voice-driven interview generation. The browser talks to a LiveKit room
 * hosted by the Gemini Live generator agent; this module owns the short-lived
 * generation record, the worker capability and the final interview creation.
 * No provider keys or worker tokens ever reach the browser.
 */
export class GenerationError extends Error {
  constructor(
    readonly code: "not_found" | "invalid_worker" | "invalid_state" | "not_configured" | "invalid_input",
    message: string,
  ) {
    super(message);
  }
}

/**
 * A row left at `completing` by a process that stopped mid-completion is
 * stranded forever unless a later attempt can take it over. `updatedAt` gives
 * a takeover boundary without a schema change: only a claim older than this
 * window may be reclaimed, so a fresh in-flight claim is never stolen.
 */
export const COMPLETION_CLAIM_EXPIRY_MS = 60_000;

const captionSchema = z
  .object({
    speaker: z.enum(["agent", "candidate"]),
    text: z.string().trim().min(1).max(1000),
  })
  .strict();

/** The six values the voice planner gathers, kept in the shared contract. */
export const generationAnswersSchema = z
  .object({
    role: z.string().trim().min(1).max(150),
    type: z.string().trim().min(1).max(40),
    level: z.string().trim().min(1).max(120),
    techstack: z.string().trim().min(1).max(1000),
    amount: z.string().trim().min(1).max(40),
    strictness: z.string().trim().min(1).max(20),
  })
  .strict();

export type Caption = z.infer<typeof captionSchema>;

function hashWorkerToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function assertWorker(recordId: string, workerToken: string) {
  const record = await db.interviewGeneration.findUnique({ where: { id: recordId } });
  if (!record) throw new GenerationError("not_found", "This generation session no longer exists.");
  const provided = hashWorkerToken(workerToken);
  const expected = Buffer.from(provided, "hex");
  const stored = Buffer.from(record.workerTokenHash, "hex");
  // crypto.timingSafeEqual throws on a length mismatch, so guard it up front.
  if (expected.length !== stored.length || !timingSafeEqual(expected, stored)) {
    throw new GenerationError("invalid_worker", "The generator credential was rejected.");
  }
  return record;
}

// The constant-time comparison stays imported from node:crypto (PR #14);
// only the value-based JSON comparison below is needed from the replay fix.
/** Value-based JSON comparison: object key order must not affect a replay. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson(record[key])}`,
    ).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

type CompletionRecord = Pick<
  InterviewGeneration,
  "id" | "userId" | "status" | "sessionId" | "invitationPath"
>;

/**
 * A stored path can be cleared while the generation row survives: revoking the
 * invitation nulls `invitationPath` (the history card must stop linking a dead
 * token). Every replay path promises a usable string, so a missing path is an
 * explicit, recoverable state instead of a silent `null` cast. The owner can
 * mint a fresh link from the dashboard's Resume control.
 */
function requireInvitationPath(value: string | null): string {
  if (!value) {
    throw new GenerationError(
      "invalid_state",
      "The invitation link for this interview was revoked. Resume it from your dashboard.",
    );
  }
  return value;
}

/**
 * The single owner of the one-interview-per-generation guarantee. Both the
 * worker completion (realtime planner) and the composed, owner-authenticated
 * completion claim the same row with one conditional write, so neither path can
 * create a second interview on a retry or concurrent call. A claim stranded at
 * `completing` by a stopped process is taken over after a bounded window using
 * `updatedAt`; the creation idempotency key stays the stable generation id.
 */
async function claimAndComplete(
  record: CompletionRecord,
  create: () => Promise<{ config: AgentConfig; session: CreatedInterview }>,
): Promise<{ invitationPath: string }> {
  if (record.status === "completed" || record.status === "confirmed") {
    if (!record.sessionId) {
      throw new GenerationError("invalid_state", "This generation has no interview to return.");
    }
    return { invitationPath: requireInvitationPath(record.invitationPath) };
  }

  // The conditional write is the only gate. A fresh `completing` row is left
  // alone; a stale one (process stopped after claiming) may be taken over.
  // PostgreSQL re-evaluates the predicate after a concurrent UPDATE, so two
  // takeovers cannot both win: the loser sees a freshly bumped `updatedAt` and
  // matches zero rows. Both worker and composed paths share this helper, and
  // `create()` below keeps passing the stable generation id as the creation
  // idempotency key, so a session made before the crash is replayed, never
  // duplicated.
  const staleBefore = new Date(Date.now() - COMPLETION_CLAIM_EXPIRY_MS);
  const claim = await db.interviewGeneration.updateMany({
    where: {
      id: record.id,
      OR: [
        { status: "collecting" },
        { status: "completing", updatedAt: { lt: staleBefore } },
      ],
    },
    data: { status: "completing" },
  });
  if (claim.count === 0) {
    const existing = await db.interviewGeneration.findUniqueOrThrow({ where: { id: record.id } });
    if (!existing.sessionId) {
      // Another caller holds a fresh claim; fail closed so it retries rather
      // than racing a second session.
      throw new GenerationError("invalid_state", "This generation is already completing; try again.");
    }
    return { invitationPath: requireInvitationPath(existing.invitationPath) };
  }

  try {
    // The generation id is stable across retries, so it is the creation
    // idempotency key. Even if the claim is released after a partial failure,
    // a retry replays the same session instead of creating a second one.
    const { config, session } = await create();
    await db.interviewGeneration.update({
      where: { id: record.id },
      data: {
        status: "completed",
        configJson: config as unknown as never,
        sessionId: session.sessionId,
        invitationPath: session.invitation.path,
      },
    });
    return { invitationPath: session.invitation.path };
  } catch (error) {
    // Release the claim so a retry can complete; the failure still propagates.
    await db.interviewGeneration.updateMany({
      where: { id: record.id, status: "completing" },
      data: { status: "collecting" },
    });
    throw error;
  }
}

/**
 * Start the composed (custom-mode) voice planner. It reuses the generation
 * record but deliberately does NOT mint a LiveKit token or dispatch the
 * realtime agent: ASR, LLM and TTS are driven by this server through the
 * caller's configured custom-mode providers.
 */
export async function startComposedGeneration(userId: string): Promise<{ id: string }> {
  const id = randomUUID();
  // The column is non-null and worker routes must never accept this record.
  // Store an inert hash; the composed path is owner-authenticated instead.
  const inertWorkerToken = randomBytes(32).toString("base64url");
  await db.interviewGeneration.create({
    data: {
      id,
      userId,
      roomName: `compose-${id}`,
      workerTokenHash: hashWorkerToken(inertWorkerToken),
    },
  });
  return { id };
}

/** Owner-scoped generation lookup shared by every composed voice route. */
export async function assertComposedOwner(userId: string, id: string): Promise<InterviewGeneration> {
  const record = await db.interviewGeneration.findFirst({ where: { id, userId } });
  if (!record) throw new GenerationError("not_found", "Generation session not found.");
  return record;
}

/**
 * Ownership check for the hot composed routes (turn, TTS), which never read
 * the generation row itself. A confirmed owner is cached for ten minutes so
 * repeated turns skip the database; a miss always checks the database and a
 * failed check is never remembered (fail closed).
 */
export async function requireComposedOwnership(userId: string, id: string): Promise<void> {
  if (await isGenerationOwnerCached(userId, id)) return;
  const record = await db.interviewGeneration.findFirst({
    where: { id, userId },
    select: { id: true },
  });
  if (!record) throw new GenerationError("not_found", "Generation session not found.");
  await rememberGenerationOwner(userId, id);
}

/**
 * Composed completion: the owner submits the LLM-validated configuration.
 * Ownership is checked at the server boundary and the one-session guarantee is
 * shared verbatim with the worker path via claimAndComplete().
 */
export async function completeComposedGeneration(userId: string, id: string, input: unknown) {
  const record = await assertComposedOwner(userId, id);
  return claimAndComplete(record, async () => {
    const candidate = input as { config?: unknown; missingFields?: unknown } | null;
    const parsed = agentCreationInputSchema.parse({
      config: candidate?.config,
      missingFields: candidate?.missingFields,
      idempotencyKey: id,
    });
    if (parsed.missingFields.length > 0) {
      throw new GenerationError(
        "invalid_input",
        "Complete every interview detail before creating the session.",
      );
    }
    const session = await createInterviewFromAgentConfig(userId, parsed);
    return { config: parsed.config, session };
  });
}

export async function startGeneration(userId: string) {
  let config;
  try {
    config = getLiveKitConfig();
  } catch {
    throw new GenerationError("not_configured", "Voice generation is not configured on this server.");
  }

  // Shared with the composed planner so both pipelines greet with the same
  // name.
  const userName = await candidateDisplayName(userId);

  const id = randomUUID();
  const roomName = `gen-${id}`;
  const workerToken = randomBytes(32).toString("base64url");
  const record = await db.interviewGeneration.create({
    data: {
      id,
      userId,
      roomName,
      workerTokenHash: hashWorkerToken(workerToken),
    },
  });

  const session = await mintParticipantToken(
    { room: roomName, identity: `candidate-${id.slice(0, 8)}`, displayName: "Candidate", url: config.url },
    { apiKey: config.apiKey, apiSecret: config.apiSecret },
  );
  try {
    await dispatchGeneratorAgent(
      { room: roomName, generationId: id, workerToken, userName, appBaseUrl: getAppBaseUrl() },
      config,
    );
  } catch {
    // Do not report a successful generation when the planner never started:
    // the candidate would wait in an idle room. Only a sanitized error crosses
    // this boundary; provider error text may contain URLs or credentials.
    console.error("generator dispatch failed");
    throw new GenerationError("not_configured", "Interview generation could not be started. Try again.");
  }
  return { id: record.id, ...session };
}

export async function getGeneration(userId: string, id: string) {
  const record = await db.interviewGeneration.findFirst({ where: { id, userId } });
  if (!record) throw new GenerationError("not_found", "Generation session not found.");
  return {
    id: record.id,
    status: record.status,
    caption: (record.captionJson as unknown as Caption | null) ?? null,
    config: (record.configJson as unknown as MappedGenerationConfig | null) ?? null,
    invitationPath: record.invitationPath,
  };
}

export async function postCaption(id: string, workerToken: string, input: unknown) {
  await assertWorker(id, workerToken);
  const caption = captionSchema.parse(input);
  // Only the caption changes: a late caption must never reset a generation
  // that already completed or was confirmed. New records start collecting.
  await db.interviewGeneration.update({
    where: { id },
    data: { captionJson: caption as unknown as never },
  });
}

/**
 * Idempotent completion (TT-8 review fix). A retried or concurrent worker
 * call must never create a second interview. The gate is a conditional write:
 * `updateMany` only flips the row that is still "collecting", so exactly one
 * caller wins the claim and proceeds; every other caller reads the (eventually
 * completed) row and returns the existing session. On any failure the claim is
 * released back to "collecting" so a retry can still complete.
 */
export async function completeGeneration(id: string, workerToken: string, input: unknown) {
  const record = await assertWorker(id, workerToken);
  return claimAndComplete(record, async () => {
    const answers = generationAnswersSchema.parse(input);
    const config = mapAnswersToConfig(answers);
    const session = await createInterviewFromAgentConfig(record.userId, {
      config,
      missingFields: [],
      idempotencyKey: id,
    });
    return { config, session };
  });
}

/**
 * Applies the candidate's confirmed, structured configuration to the session
 * created by the planner. The model produces a zod-validated object; the UI
 * never posts free text. The confirmed category is applied to the session too
 * (id + code + name snapshots), so changing the category in the review form is
 * not a no-op — it mirrors the manual details-edit path.
 */
export async function confirmGeneration(
  userId: string,
  id: string,
  input: unknown,
): Promise<{ invitationPath: string; sessionId: string }> {
  const record = await db.interviewGeneration.findFirst({ where: { id, userId } });
  if (!record) throw new GenerationError("not_found", "Generation session not found.");
  // The schema is also statically imported at the top; no dynamic re-import.
  const parsed = agentConfigSchema.parse(input);
  // An omitted stack is an explicit empty stack: store it that way so a
  // replay with the same omissions compares equal and the session is stable.
  const config = { ...parsed, techStack: parsed.techStack ?? [] };
  if (record.status === "confirmed" && record.sessionId) {
    // Replaying the same confirmation returns the original invitation. A
    // different configuration is a distinct outcome: it cannot rewrite the
    // session the candidate already reviewed.
    if (record.configJson != null && stableJson(record.configJson) === stableJson(config)) {
      return {
        invitationPath: requireInvitationPath(record.invitationPath),
        sessionId: record.sessionId,
      };
    }
    throw new GenerationError(
      "invalid_state",
      "This generation was already confirmed with a different configuration.",
    );
  }
  if (record.status !== "completed" || !record.sessionId) {
    throw new GenerationError("invalid_state", "This generation is not ready to confirm.");
  }
  const sessionId = record.sessionId;
  // Fail fast on an unavailable category before opening a transaction.
  const category = await db.interviewCategory.findFirst({
    where: { categoryCode: config.category, isActive: true },
    select: { categoryId: true, categoryName: true },
  });
  if (!category) {
    throw new GenerationError("invalid_state", "The selected interview category is not available.");
  }
  const session = await db.interviewSession.findUnique({
    where: { sessionId },
    select: { runtimeMode: true },
  });
  if (!session) {
    throw new GenerationError("invalid_state", "This generation has no interview to confirm.");
  }
  // Generate the fixed primary-question set from the FINAL reviewed config,
  // before the confirmation claim. A custom runtime must not open a room
  // without it; a realtime runtime keeps its own agent and may have no text
  // LLM route, so a missing plan is tolerated there.
  let plannedQuestions: string[] | null = null;
  try {
    plannedQuestions = await generateQuestionPlanForUser(userId, {
      jobRole: config.jobRole,
      jobDescription: config.jobDescription,
      experienceLevel: config.experienceLevel,
      techStack: config.techStack,
      questionCount: config.questionCount,
      evaluationMode: config.strictness,
      category: config.category,
      categoryName: category.categoryName,
    }, session.runtimeMode === "preset_realtime" ? "realtime" : "custom");
  } catch {
    if (session.runtimeMode === "custom") {
      // A concurrent request may have confirmed this exact configuration while
      // our question generation was running. Re-read before reporting a
      // provider failure: the confirmation already succeeded, so its retry must
      // replay the stored invitation instead of turning into a setup error.
      const confirmed = await db.interviewGeneration.findFirst({ where: { id, userId } });
      if (
        confirmed?.status === "confirmed" &&
        confirmed.sessionId &&
        confirmed.invitationPath &&
        confirmed.configJson != null &&
        stableJson(confirmed.configJson) === stableJson(config)
      ) {
        return { invitationPath: confirmed.invitationPath, sessionId: confirmed.sessionId };
      }
      throw new GenerationError(
        "not_configured",
        "The interview questions could not be generated. Check your AI configuration and try again.",
      );
    }
  }
  const replay = await db.$transaction(async (tx) => {
    // Claim the transition under the same transaction as the session write:
    // only one request can move completed -> confirmed, so a concurrent retry
    // can never write the candidate-reviewed session twice.
    const claimed = await tx.interviewGeneration.updateMany({
      where: { id, userId, status: "completed" },
      data: { configJson: config as unknown as never, status: "confirmed" },
    });
    if (claimed.count === 0) {
      // A concurrent request may have won the claim between our first read and
      // this transaction. Re-read inside the transaction: a retry carrying the
      // same normalized configuration replays the stored invitation, while a
      // different config (or an unclaimable state) keeps failing closed.
      const confirmed = await tx.interviewGeneration.findFirst({ where: { id, userId } });
      if (
        confirmed?.status === "confirmed" &&
        confirmed.sessionId &&
        confirmed.invitationPath &&
        confirmed.configJson != null &&
        stableJson(confirmed.configJson) === stableJson(config)
      ) {
        return { invitationPath: confirmed.invitationPath, sessionId: confirmed.sessionId };
      }
      throw new GenerationError("invalid_state", "This generation is not ready to confirm.");
    }
    // Re-read the category inside the claim (the pre-flight check above is
    // only advisory) so a deactivation between the two cannot strand a
    // confirmed transition with stale snapshots.
    const category = await tx.interviewCategory.findFirst({
      where: { categoryCode: config.category, isActive: true },
      select: { categoryId: true, categoryName: true },
    });
    if (!category) {
      throw new GenerationError("invalid_state", "The selected interview category is not available.");
    }
    await tx.interviewSession.update({
      where: { sessionId },
      data: {
        jobRole: config.jobRole,
        jobDescription: config.jobDescription || null,
        experienceLevel: config.experienceLevel ?? null,
        // PR #13 normalises an omitted stack to [] so replays compare equal.
        techStack: config.techStack as unknown as never,
        questionCount: config.questionCount ?? null,
        evaluationMode: config.strictness,
        categoryId: category.categoryId,
        categoryCodeSnapshot: config.category,
        categoryNameSnapshot: category.categoryName,
      },
    });
    if (plannedQuestions) {
      await replaceQuestionPlan(tx, sessionId, plannedQuestions);
    }
    return null;
  });
  if (replay) return replay;
  // Re-read the path: revocation clears it in a different transaction, so the
  // record read at the top of this call may already be stale.
  const confirmed = await db.interviewGeneration.findUniqueOrThrow({
    where: { id },
    select: { invitationPath: true },
  });
  return {
    invitationPath: requireInvitationPath(confirmed.invitationPath),
    sessionId,
  };
}
