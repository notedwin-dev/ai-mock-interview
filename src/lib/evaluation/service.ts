import { Prisma } from "@/generated/prisma/client";
import { generateJson, LlmError, type LlmRoute } from "@/lib/ai/llm";
import { db } from "@/lib/db";
import { resolveForOutboundCall } from "@/lib/providers/config";
import { buildEvaluationPrompt, MAX_UNITS, type EvaluationUnitPromptInput } from "./prompt";
import {
  criterionLabel,
  EVALUATION_CRITERIA,
  PROMPT_VERSION,
  RUBRIC_VERSION,
  weightsFor,
} from "./rubric";
import { evaluationReportSchema, type EvaluationReport } from "./schema";
import { overallScore, weightedScore } from "./score";

export type EvaluationStatus = "queued" | "processing" | "completed" | "failed";
export type EvaluationErrorCode =
  | "not_found"
  | "invalid_state"
  | "scorer_not_configured"
  | "no_assessable_units"
  | "transcript_too_large"
  | "provider_failed"
  | "worker_failed"
  | "invalid_output";

export class EvaluationError extends Error {
  readonly code: EvaluationErrorCode;

  constructor(code: EvaluationErrorCode, message: string) {
    super(message);
    this.name = "EvaluationError";
    this.code = code;
  }
}

export interface EvaluationCriterionDto {
  code: string;
  label: string;
  score: number;
  maxScore: number;
  weight: number;
  evidence: string | null;
  rationale: string | null;
}

export interface EvaluationUnitDto {
  unitNumber: number;
  question: string;
  candidateResponse: string;
  score: number;
  feedback: string;
  recommendedAnswer: string;
  strengths: string[];
  improvementAreas: string[];
  criteria: EvaluationCriterionDto[];
}

export interface EvaluationReportDto {
  overallScore: number;
  summary: string;
  strengths: string[];
  improvementAreas: string[];
  mode: string;
  rubricVersion: string;
  promptVersion: string;
  scorer: { providerName: string; modelId: string };
  units: EvaluationUnitDto[];
}

export interface EvaluationState {
  status: EvaluationStatus | "unavailable";
  errorCode: string | null;
  retryable: boolean;
  report: EvaluationReportDto | null;
  updatedAt: string | null;
}

interface LoadedUnit extends EvaluationUnitPromptInput {
  assessmentUnitId: string;
}

function asStringArray(value: Prisma.JsonValue | null): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

async function loadSession(userId: string, sessionId: string) {
  const session = await db.interviewSession.findFirst({
    where: { sessionId, userId },
    select: {
      sessionId: true,
      userId: true,
      status: true,
      jobRole: true,
      categoryCodeSnapshot: true,
      categoryNameSnapshot: true,
      evaluationMode: true,
      completedAt: true,
    },
  });
  if (!session) throw new EvaluationError("not_found", "Interview not found.");
  return session;
}

async function loadUnits(sessionId: string): Promise<{ units: LoadedUnit[]; transcript: string }> {
  const [rows, allMessages] = await Promise.all([
    db.interviewAssessmentUnit.findMany({
      where: { sessionId },
      orderBy: { unitNumber: "asc" },
      select: {
        assessmentUnitId: true,
        unitNumber: true,
        messages: {
          orderBy: { sequenceNumber: "asc" },
          select: { speakerType: true, contentText: true },
        },
      },
    }),
    db.conversationMessage.findMany({
      where: { sessionId },
      orderBy: { sequenceNumber: "asc" },
      select: { speakerType: true, contentText: true },
    }),
  ]);

  const units: LoadedUnit[] = [];
  for (const row of rows) {
    const question = row.messages.find((message) => message.speakerType === "interviewer")?.contentText?.trim();
    const responses = row.messages
      .filter((message) => message.speakerType === "candidate")
      .map((message) => message.contentText.trim())
      .filter(Boolean);
    if (!question || responses.length === 0) continue;
    units.push({
      assessmentUnitId: row.assessmentUnitId,
      unitNumber: row.unitNumber,
      question,
      candidateResponse: responses.join("\n\n"),
    });
  }

  return {
    units: units.slice(0, MAX_UNITS),
    transcript: allMessages
      .map((message) => `${message.speakerType === "candidate" ? "Candidate" : "Interviewer"}: ${message.contentText}`)
      .join("\n"),
  };
}

async function resolveScorer(userId: string): Promise<LlmRoute> {
  try {
    const resolved = await resolveForOutboundCall(userId, "scorer");
    return {
      providerName: resolved.providerName,
      providerType: resolved.providerType,
      baseUrl: resolved.baseUrl,
      modelId: resolved.modelId,
      apiKey: resolved.apiKey,
    };
  } catch {
    throw new EvaluationError(
      "scorer_not_configured",
      "Configure a validated feedback scorer in AI configuration before generating feedback.",
    );
  }
}

/** Creates the one evaluation record for a completed interview, if absent. */
export async function ensureEvaluation(userId: string, sessionId: string) {
  const session = await loadSession(userId, sessionId);
  if (session.status !== "completed") {
    throw new EvaluationError("invalid_state", "Feedback is available after the interview is completed.");
  }
  const scorer = await resolveScorer(userId);
  return db.interviewEvaluation.upsert({
    where: { sessionId },
    create: {
      sessionId,
      scorerProviderNameSnapshot: scorer.providerName,
      scorerModelId: scorer.modelId,
      rubricVersion: RUBRIC_VERSION,
      promptVersion: PROMPT_VERSION,
      evaluationStatus: "queued",
    },
    update: {},
  });
}

/**
 * Completion entry point for background scheduling. The room does not know
 * the owner id (the invitation link deliberately carries no account data), so
 * resolve it here and keep the same idempotent ensure + claim path.
 */
export async function ensureEvaluationForSession(sessionId: string) {
  const session = await db.interviewSession.findUnique({
    where: { sessionId },
    select: { userId: true },
  });
  if (!session) return null;
  return ensureEvaluation(session.userId, sessionId);
}

/** Best-effort completion hook: a failed schedule leaves the queued row for the viewer. */
export async function ensureAndRunEvaluation(sessionId: string): Promise<void> {
  try {
    await ensureEvaluationForSession(sessionId);
    await runEvaluation(sessionId);
  } catch (error) {
    console.warn(
      "evaluation schedule deferred",
      sessionId,
      error instanceof EvaluationError ? error.code : "unexpected",
    );
  }
}

/** Five-minute worker lease; a terminated worker's claim becomes recoverable after it. */
export const EVALUATION_LEASE_MS = 5 * 60 * 1000;

/** Attempts include the first worker pass; the failure handler uses the same bound. */
export const MAX_EVALUATION_ATTEMPTS = 3;

export interface EvaluationClaim {
  evaluationId: string;
  attemptCount: number;
}

/**
 * Atomically claims the session's evaluation for one worker pass. The update
 * matches the state observed inside the same transaction, so concurrent
 * readers cannot both claim the row: PostgreSQL re-checks the WHERE clause
 * after a competing claimant commits, and a changed status/attempt/lock makes
 * the second update affect zero rows. An expired processing row at the
 * attempt limit is moved to terminal failure instead of being reclaimed.
 */
export async function claimEvaluation(sessionId: string): Promise<EvaluationClaim | null> {
  return db.$transaction(async (tx) => {
    const current = await tx.interviewEvaluation.findUnique({
      where: { sessionId },
      select: {
        evaluationId: true,
        evaluationStatus: true,
        attemptCount: true,
        lockedAt: true,
        nextRetryAt: true,
        startedAt: true,
      },
    });
    if (
      !current ||
      current.evaluationStatus === "completed" ||
      current.evaluationStatus === "failed"
    ) {
      return null;
    }
    const leaseLive =
      current.evaluationStatus === "processing" &&
      current.lockedAt !== null &&
      Date.now() - current.lockedAt.getTime() < EVALUATION_LEASE_MS;
    if (leaseLive) return null;

    if (
      current.evaluationStatus === "processing" &&
      current.attemptCount >= MAX_EVALUATION_ATTEMPTS
    ) {
      // The worker that owned this expired lease never reached the failure
      // handler (process crash/termination). Without a terminal transition,
      // every status poll could start yet another scorer call indefinitely.
      // Queued rows skip this check so an explicit manual retry still works.
      await tx.interviewEvaluation.updateMany({
        where: {
          sessionId,
          evaluationStatus: "processing",
          attemptCount: current.attemptCount,
          lockedAt: current.lockedAt,
        },
        data: {
          evaluationStatus: "failed",
          lastErrorCode: "worker_failed",
          lockedAt: null,
          nextRetryAt: null,
        },
      });
      return null;
    }

    if (current.nextRetryAt && current.nextRetryAt.getTime() > Date.now()) return null;

    const now = new Date();
    const claimed = await tx.interviewEvaluation.updateMany({
      // Every observed field a competing claim could change is part of the
      // predicate; matching only sessionId would let a second reader that saw
      // the same queued row overwrite the first claimant's lease.
      where: {
        sessionId,
        evaluationStatus: current.evaluationStatus,
        attemptCount: current.attemptCount,
        lockedAt: current.lockedAt,
        nextRetryAt: current.nextRetryAt,
      },
      data: {
        evaluationStatus: "processing",
        lockedAt: now,
        startedAt: current.startedAt ?? now,
        attemptCount: { increment: 1 },
        lastErrorCode: null,
      },
    });
    if (claimed.count !== 1) return null;
    return { evaluationId: current.evaluationId, attemptCount: current.attemptCount + 1 };
  });
}

/**
 * Claims and runs one evaluation. Safe to call from multiple requests: only
 * one worker owns the row per attempt, and a worker whose lease was superseded
 * cannot publish or fail the newer attempt.
 */
export async function runEvaluation(sessionId: string): Promise<void> {
  const claimed = await claimEvaluation(sessionId);
  if (!claimed) return;

  let errorCode: EvaluationErrorCode = "provider_failed";
  try {
    const session = await db.interviewSession.findUnique({
      where: { sessionId },
      select: {
        userId: true,
        jobRole: true,
        categoryCodeSnapshot: true,
        categoryNameSnapshot: true,
        evaluationMode: true,
      },
    });
    if (!session) throw new EvaluationError("not_found", "Interview not found.");
    const { units, transcript } = await loadUnits(sessionId);
    if (units.length === 0) {
      throw new EvaluationError("no_assessable_units", "No answers were recorded for this interview.");
    }
    const scorer = await resolveScorer(session.userId);
    const { instructions, prompt } = buildEvaluationPrompt({
      jobRole: session.jobRole,
      categoryCode: session.categoryCodeSnapshot,
      categoryName: session.categoryNameSnapshot,
      evaluationMode: session.evaluationMode,
      transcript,
      units,
    });
    const output = await generateJson(scorer, {
      schema: evaluationReportSchema,
      instructions,
      prompt,
    });
    const report = evaluationReportSchema.parse(output);
    validateReportUnits(report, units);

    const unitScores = new Map(
      report.units.map((unit) => [unit.unitNumber, weightedScore(unit.criteria, session.evaluationMode)]),
    );
    const total = overallScore(report.units, session.evaluationMode);

    const finalized = await db.$transaction(async (tx) => {
      // Claim the final transition before touching answer rows. A worker whose
      // lease was superseded (or that lost the race to another finisher) must
      // not delete or replace the newer report.
      const owned = await tx.interviewEvaluation.updateMany({
        where: {
          sessionId,
          evaluationStatus: "processing",
          attemptCount: claimed.attemptCount,
        },
        data: {
          scorerProviderNameSnapshot: scorer.providerName,
          scorerModelId: scorer.modelId,
          evaluationStatus: "completed",
          interviewSummary: report.interviewSummary,
          overallScore: total,
          strengthsJson: report.strengths as unknown as Prisma.InputJsonValue,
          improvementAreasJson: report.improvementAreas as unknown as Prisma.InputJsonValue,
          completedAt: new Date(),
          lockedAt: null,
          nextRetryAt: null,
          lastErrorCode: null,
        },
      });
      if (owned.count !== 1) return false;

      await tx.answerEvaluation.deleteMany({ where: { evaluationId: claimed.evaluationId } });
      for (const unit of report.units) {
        const source = units.find((candidate) => candidate.unitNumber === unit.unitNumber)!;
        const answer = await tx.answerEvaluation.create({
          data: {
            evaluationId: claimed.evaluationId,
            assessmentUnitId: source.assessmentUnitId,
            overallScore: unitScores.get(unit.unitNumber) ?? total,
            feedbackText: unit.feedback,
            recommendedAnswer: unit.recommendedAnswer,
            strengthsJson: unit.strengths as unknown as Prisma.InputJsonValue,
            improvementAreasJson: unit.improvementAreas as unknown as Prisma.InputJsonValue,
          },
          select: { answerEvaluationId: true },
        });
        await tx.evaluationCriterionScore.createMany({
          data: unit.criteria.map((criterion) => ({
            answerEvaluationId: answer.answerEvaluationId,
            criterionCode: criterion.criterionCode,
            criterionLabelSnapshot: criterionLabel(criterion.criterionCode),
            scoreValue: criterion.score,
            maxScore: 5,
            weightSnapshot: weightsFor(session.evaluationMode)[criterion.criterionCode] / 10_000,
            evidenceText: criterion.evidence,
            rationale: criterion.rationale,
          })),
        });
      }
      return true;
    });
    if (!finalized) {
      console.warn("evaluation result discarded; another attempt owns the row", sessionId, claimed.attemptCount);
    }
    return;
  } catch (error) {
    if (error instanceof EvaluationError) {
      errorCode = error.code;
    } else if (error instanceof LlmError) {
      errorCode = error.code === "invalid_output" ? "invalid_output" : "provider_failed";
    } else if (error instanceof Error && error.message === "transcript_too_large") {
      errorCode = "transcript_too_large";
    }
    const attempt = claimed.attemptCount;
    const terminal = attempt >= MAX_EVALUATION_ATTEMPTS || errorCode === "no_assessable_units" || errorCode === "scorer_not_configured";
    // Release only this attempt's lease. If another worker has since claimed
    // the row (or completed it), leave that newer state untouched.
    const released = await db.interviewEvaluation
      .updateMany({
        where: {
          sessionId,
          evaluationStatus: "processing",
          attemptCount: claimed.attemptCount,
        },
        data: {
          evaluationStatus: terminal ? "failed" : "queued",
          lastErrorCode: errorCode,
          lockedAt: null,
          nextRetryAt: terminal ? null : new Date(Date.now() + attempt * 30_000),
        },
      })
      .catch(() => null);
    if (!released || released.count === 0) {
      console.warn("evaluation failure discarded; another attempt owns the row", sessionId, claimed.attemptCount);
      return;
    }
    console.error("evaluation failed", sessionId, errorCode);
  }
}

function validateReportUnits(report: EvaluationReport, units: LoadedUnit[]) {
  if (report.units.length !== units.length) {
    throw new EvaluationError("invalid_output", "The scorer did not return every assessment unit.");
  }
  const expected = new Set(units.map((unit) => unit.unitNumber));
  const requiredCriteria = new Set(EVALUATION_CRITERIA.map((criterion) => criterion.code));
  for (const unit of report.units) {
    if (!expected.delete(unit.unitNumber)) {
      throw new EvaluationError("invalid_output", "The scorer returned an unknown or duplicate assessment unit.");
    }
    const returned = new Set(unit.criteria.map((criterion) => criterion.criterionCode));
    if (returned.size !== requiredCriteria.size || [...requiredCriteria].some((code) => !returned.has(code))) {
      throw new EvaluationError("invalid_output", "The scorer did not return every rubric criterion exactly once.");
    }
  }
  if (expected.size > 0) {
    throw new EvaluationError("invalid_output", "The scorer did not return every assessment unit.");
  }
}

/** Owner-scoped status + report for the feedback page and polling client. */
export async function getEvaluationState(
  userId: string,
  sessionId: string,
): Promise<EvaluationState> {
  const session = await loadSession(userId, sessionId);
  let evaluation = await db.interviewEvaluation.findUnique({ where: { sessionId } });
  if (!evaluation && session.status === "completed") {
    try {
      evaluation = await ensureEvaluation(userId, sessionId);
    } catch (error) {
      if (error instanceof EvaluationError && error.code === "scorer_not_configured") {
        return {
          status: "unavailable",
          errorCode: "scorer_not_configured",
          retryable: false,
          report: null,
          updatedAt: null,
        };
      }
      throw error;
    }
  }
  if (!evaluation) {
    return {
      status: "unavailable",
      errorCode: "not_completed",
      retryable: false,
      report: null,
      updatedAt: null,
    };
  }
  if (evaluation.evaluationStatus !== "completed") {
    return {
      status: evaluation.evaluationStatus as EvaluationStatus,
      errorCode: evaluation.lastErrorCode,
      retryable: evaluation.evaluationStatus === "failed" || evaluation.evaluationStatus === "queued",
      report: null,
      updatedAt: evaluation.updatedAt.toISOString(),
    };
  }
  return {
    status: "completed",
    errorCode: null,
    retryable: false,
    report: await buildReport(sessionId, evaluation),
    updatedAt: evaluation.updatedAt.toISOString(),
  };
}

async function buildReport(
  sessionId: string,
  evaluation: {
    evaluationId: string;
    overallScore: unknown;
    interviewSummary: string | null;
    strengthsJson: Prisma.JsonValue | null;
    improvementAreasJson: Prisma.JsonValue | null;
    rubricVersion: string;
    promptVersion: string;
    scorerProviderNameSnapshot: string;
    scorerModelId: string;
  },
): Promise<EvaluationReportDto> {
  const session = await db.interviewSession.findUniqueOrThrow({
    where: { sessionId },
    select: { evaluationMode: true },
  });
  const answers = await db.answerEvaluation.findMany({
    where: { evaluationId: evaluation.evaluationId },
    include: {
      assessmentUnit: {
        select: {
          unitNumber: true,
          messages: {
            orderBy: { sequenceNumber: "asc" },
            select: { speakerType: true, contentText: true },
          },
        },
      },
      criterionScores: { orderBy: { criterionCode: "asc" } },
    },
  });
  const units = answers
    .map((answer) => {
      const question = answer.assessmentUnit.messages.find(
        (message) => message.speakerType === "interviewer",
      )?.contentText ?? "";
      const candidateResponse = answer.assessmentUnit.messages
        .filter((message) => message.speakerType === "candidate")
        .map((message) => message.contentText)
        .join("\n\n");
      return {
        unitNumber: answer.assessmentUnit.unitNumber,
        question,
        candidateResponse,
        score: Number(answer.overallScore),
        feedback: answer.feedbackText,
        recommendedAnswer: answer.recommendedAnswer,
        strengths: asStringArray(answer.strengthsJson),
        improvementAreas: asStringArray(answer.improvementAreasJson),
        criteria: answer.criterionScores.map((criterion) => ({
          code: criterion.criterionCode,
          label: criterion.criterionLabelSnapshot,
          score: criterion.scoreValue,
          maxScore: criterion.maxScore,
          weight: Number(criterion.weightSnapshot),
          evidence: criterion.evidenceText,
          rationale: criterion.rationale,
        })),
      };
    })
    .sort((left, right) => left.unitNumber - right.unitNumber);
  return {
    overallScore: Number(evaluation.overallScore ?? 0),
    summary: evaluation.interviewSummary ?? "",
    strengths: asStringArray(evaluation.strengthsJson),
    improvementAreas: asStringArray(evaluation.improvementAreasJson),
    mode: session.evaluationMode,
    rubricVersion: evaluation.rubricVersion,
    promptVersion: evaluation.promptVersion,
    scorer: {
      providerName: evaluation.scorerProviderNameSnapshot,
      modelId: evaluation.scorerModelId,
    },
    units,
  };
}

/**
 * Resets a failed evaluation so the feedback page can retry it. Returns
 * whether this call actually transitioned the row: a stale retry aimed at an
 * already queued/completed evaluation must not be reported as queued.
 */
export async function retryEvaluation(userId: string, sessionId: string): Promise<boolean> {
  await loadSession(userId, sessionId);
  const retried = await db.interviewEvaluation.updateMany({
    where: { sessionId, evaluationStatus: "failed" },
    data: {
      evaluationStatus: "queued",
      lastErrorCode: null,
      lockedAt: null,
      nextRetryAt: null,
    },
  });
  return retried.count === 1;
}
