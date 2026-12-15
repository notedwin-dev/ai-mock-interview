import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";

const generateJsonMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/llm")>();
  return { ...actual, generateJson: generateJsonMock };
});

import { createProviderConfiguration } from "@/lib/providers/config";
import { EVALUATION_CRITERIA } from "./rubric";
import {
  claimEvaluation,
  ensureEvaluationForSession,
  EVALUATION_LEASE_MS,
  MAX_EVALUATION_ATTEMPTS,
  retryEvaluation,
  runEvaluation,
} from "./service";

/**
 * Integration tests for the evaluation worker against the dedicated
 * TEST_DATABASE_URL database (docs/TESTING.md). The suite is skipped when the
 * variable is unset, so the default `pnpm test` stays hermetic.
 */
const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

const TABLES = [`"user_account"`, `"interview_category"`];

let db: PrismaClient;

d("evaluation worker service (integration)", () => {
  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }) });
    process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
    process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";
  });

  afterAll(async () => {
    await db.$disconnect();
    delete process.env["PROVIDER_ENCRYPTION_MASTER_KEY"];
    delete process.env["PROVIDER_ENCRYPTION_KEY_VERSION"];
  });

  beforeEach(async () => {
    generateJsonMock.mockReset();
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  async function createUser(): Promise<string> {
    const account = await db.userAccount.create({
      data: {
        email: `evaluation-${randomUUID()}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });
    return account.userId;
  }

  async function createScorerConfig(userId: string): Promise<void> {
    await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "openai",
      apiKey: "sk-test-scorer",
      capabilities: { scorer: { modelId: "gpt-4o-mini" } },
    });
  }

  async function createSession(userId: string): Promise<string> {
    const category = await db.interviewCategory.create({
      data: {
        categoryCode: `eval-${randomUUID().slice(0, 8)}`,
        categoryName: "Evaluation test",
        displayOrder: 1,
      },
    });
    const session = await db.interviewSession.create({
      data: {
        userId,
        jobRole: "Software Engineer",
        categoryId: category.categoryId,
        categoryCodeSnapshot: category.categoryCode,
        categoryNameSnapshot: category.categoryName,
        evaluationMode: "balanced",
        runtimeMode: "custom",
        providerRouteSnapshot: {},
        interviewerPromptVersion: "test-v1",
        status: "completed",
        startedAt: new Date(),
        completedAt: new Date(),
      },
    });
    return session.sessionId;
  }

  async function createUnit(sessionId: string): Promise<void> {
    const unit = await db.interviewAssessmentUnit.create({
      data: {
        sessionId,
        unitNumber: 1,
        status: "closed",
        closedAt: new Date(),
      },
    });
    await db.conversationMessage.createMany({
      data: [
        {
          sessionId,
          assessmentUnitId: unit.assessmentUnitId,
          sequenceNumber: 1,
          speakerType: "interviewer",
          messageKind: "primary_question",
          contentText: "Tell me about a project you shipped.",
        },
        {
          sessionId,
          assessmentUnitId: unit.assessmentUnitId,
          sequenceNumber: 2,
          speakerType: "candidate",
          messageKind: "candidate_response",
          contentText: "I shipped a web app with a small team.",
        },
      ],
    });
  }

  async function createEvaluation(sessionId: string): Promise<void> {
    await db.interviewEvaluation.create({
      data: {
        sessionId,
        scorerProviderNameSnapshot: "openai",
        scorerModelId: "gpt-4o-mini",
        rubricVersion: "test-rubric",
        promptVersion: "test-prompt",
      },
    });
  }

  async function setupEvaluation(): Promise<{ userId: string; sessionId: string }> {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    await createEvaluation(sessionId);
    return { userId, sessionId };
  }

  async function waitFor<T>(read: () => Promise<T | null>, timeoutMs = 5_000): Promise<T> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const value = await read();
      if (value !== null) return value;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for the expected database state.");
  }

  it("creates the evaluation when completion schedules it", async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    await createScorerConfig(userId);

    const row = await ensureEvaluationForSession(sessionId);

    expect(row?.evaluationStatus).toBe("queued");
    expect(row?.scorerProviderNameSnapshot).toBe("openai");
  });

  it("completes an evaluation and writes unit scores from a valid report", async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    await createScorerConfig(userId);
    await createUnit(sessionId);
    await ensureEvaluationForSession(sessionId);
    generateJsonMock.mockResolvedValue({
      interviewSummary: "Solid answers overall.",
      strengths: ["Clear structure"],
      improvementAreas: ["Add metrics"],
      units: [
        {
          unitNumber: 1,
          feedback: "Good project story.",
          recommendedAnswer: "Describe the outcome with numbers.",
          strengths: ["Clear ownership"],
          improvementAreas: ["Quantify impact"],
          criteria: EVALUATION_CRITERIA.map((criterion) => ({
            criterionCode: criterion.code,
            score: 4,
            evidence: "Described a shipped app.",
            rationale: "Concrete example.",
          })),
        },
      ],
    });

    await runEvaluation(sessionId);

    const row = await db.interviewEvaluation.findUnique({
      where: { sessionId },
      include: {
        answerEvaluations: { include: { criterionScores: true } },
      },
    });
    expect(row?.evaluationStatus).toBe("completed");
    expect(Number(row?.overallScore)).toBe(4);
    expect(row?.lastErrorCode).toBeNull();
    expect(row?.lockedAt).toBeNull();
    expect(row?.completedAt).not.toBeNull();
    expect(row?.answerEvaluations).toHaveLength(1);
    expect(row?.answerEvaluations[0]?.feedbackText).toBe("Good project story.");
    expect(row?.answerEvaluations[0]?.criterionScores).toHaveLength(EVALUATION_CRITERIA.length);
  });

  it("completes an evaluation when every answer is a non-answer scoring 0", async () => {
    // Regression: staging failed to generate feedback because the scorer
    // returned score 0 with an empty strengths list for "I don't know" answers.
    // A candidate who cannot answer must still receive a completed report.
    const userId = await createUser();
    const sessionId = await createSession(userId);
    await createScorerConfig(userId);
    await createUnit(sessionId);
    await ensureEvaluationForSession(sessionId);
    generateJsonMock.mockResolvedValue({
      interviewSummary: "The candidate did not answer this question.",
      strengths: [],
      improvementAreas: ["Study the fundamentals."],
      units: [
        {
          unitNumber: 1,
          feedback: "No answer was given.",
          recommendedAnswer: "Explain the topic with a concrete example.",
          strengths: [],
          improvementAreas: ["Learn the core concepts."],
          criteria: EVALUATION_CRITERIA.map((criterion) => ({
            criterionCode: criterion.code,
            score: 0,
            evidence: "I don't know.",
            rationale: "No assessable content.",
          })),
        },
      ],
    });

    await runEvaluation(sessionId);

    const row = await db.interviewEvaluation.findUnique({
      where: { sessionId },
      include: { answerEvaluations: { include: { criterionScores: true } } },
    });
    expect(row?.evaluationStatus).toBe("completed");
    expect(row?.lastErrorCode).toBeNull();
    // Number(null) is 0, so a missing score must be rejected before conversion.
    expect(row?.overallScore).not.toBeNull();
    expect(Number(row?.overallScore)).toBe(0);
    const criterionScores = row?.answerEvaluations[0]?.criterionScores ?? [];
    expect(criterionScores).toHaveLength(EVALUATION_CRITERIA.length);
    expect(criterionScores.every((score) => score.scoreValue === 0)).toBe(true);
  });

  it("lets exactly one concurrent caller claim a queued evaluation", async () => {
    const { sessionId } = await setupEvaluation();

    const claims = await Promise.all(
      Array.from({ length: 6 }, () => claimEvaluation(sessionId)),
    );

    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    expect(claims.find((claim) => claim !== null)?.attemptCount).toBe(1);
    const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("processing");
    expect(row.attemptCount).toBe(1);
    expect(row.lockedAt).not.toBeNull();
  });

  it.each([1, MAX_EVALUATION_ATTEMPTS])(
    "does not claim a processing evaluation with a live lease at attempt %i",
    async (attemptCount) => {
      const { sessionId } = await setupEvaluation();
      await db.interviewEvaluation.update({
        where: { sessionId },
        data: {
          evaluationStatus: "processing",
          attemptCount,
          lockedAt: new Date(),
        },
      });

      await expect(claimEvaluation(sessionId)).resolves.toBeNull();

      const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
      expect(row.attemptCount).toBe(attemptCount);
      expect(row.evaluationStatus).toBe("processing");
    },
  );

  it("recovers a processing evaluation whose lease expired", async () => {
    const { sessionId } = await setupEvaluation();
    await createUnit(sessionId);
    // No scorer row: the recovered attempt fails terminally, which is enough
    // to prove the claim was taken over.
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: {
        evaluationStatus: "processing",
        attemptCount: 1,
        lockedAt: new Date(Date.now() - EVALUATION_LEASE_MS - 1_000),
      },
    });

    await runEvaluation(sessionId);

    const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.attemptCount).toBe(2);
    expect(row.evaluationStatus).toBe("failed");
    expect(row.lastErrorCode).toBe("scorer_not_configured");
  });

  it("fails an expired processing evaluation that reached the attempt limit", async () => {
    const { sessionId } = await setupEvaluation();
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: {
        evaluationStatus: "processing",
        attemptCount: MAX_EVALUATION_ATTEMPTS,
        lockedAt: new Date(Date.now() - EVALUATION_LEASE_MS - 1_000),
      },
    });

    await runEvaluation(sessionId);

    // No claim, so the scorer is never called and the count cannot grow.
    expect(generateJsonMock).not.toHaveBeenCalled();
    const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("failed");
    expect(row.attemptCount).toBe(MAX_EVALUATION_ATTEMPTS);
    expect(row.lastErrorCode).toBe("worker_failed");
    expect(row.completedAt).toBeNull();
    expect(row.lockedAt).toBeNull();
    expect(row.nextRetryAt).toBeNull();
  });

  it("keeps a queued evaluation claimable at the attempt limit for manual retry", async () => {
    const { sessionId } = await setupEvaluation();
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: {
        evaluationStatus: "queued",
        attemptCount: MAX_EVALUATION_ATTEMPTS,
        lockedAt: null,
        nextRetryAt: null,
      },
    });

    const claim = await claimEvaluation(sessionId);

    expect(claim?.attemptCount).toBe(MAX_EVALUATION_ATTEMPTS + 1);
    const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("processing");
    expect(row.attemptCount).toBe(MAX_EVALUATION_ATTEMPTS + 1);
    expect(row.lockedAt).not.toBeNull();
  });

  it("does not let a superseded worker overwrite a completed evaluation", async () => {
    const { userId, sessionId } = await setupEvaluation();
    await createScorerConfig(userId);
    await createUnit(sessionId);

    let finishGeneration!: (value: unknown) => void;
    const generation = new Promise((resolve) => {
      finishGeneration = resolve;
    });
    generateJsonMock.mockImplementationOnce(() => generation);

    const staleWorker = runEvaluation(sessionId);
    await waitFor(async () => {
      const row = await db.interviewEvaluation.findUnique({ where: { sessionId } });
      return row?.evaluationStatus === "processing" && row.attemptCount === 1 ? row : null;
    });

    // A later worker takes over the expired lease and completes the report
    // while the first worker is still paused inside the scorer call.
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: {
        evaluationStatus: "completed",
        attemptCount: 2,
        lockedAt: null,
        completedAt: new Date(),
        interviewSummary: "report from the newer attempt",
        lastErrorCode: null,
      },
    });

    // The paused worker now fails (invalid scorer output). The failure must not
    // be written over the newer report.
    finishGeneration({});
    await staleWorker;

    const row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("completed");
    expect(row.attemptCount).toBe(2);
    expect(row.interviewSummary).toBe("report from the newer attempt");
    expect(row.lastErrorCode).toBeNull();
    expect(row.completedAt).not.toBeNull();
  });

  it("acknowledges only a failed-to-queued retry", async () => {
    const { userId, sessionId } = await setupEvaluation();
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: { evaluationStatus: "failed", attemptCount: 3, lastErrorCode: "provider_failed" },
    });

    await expect(retryEvaluation(userId, sessionId)).resolves.toBe(true);
    let row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("queued");
    expect(row.lastErrorCode).toBeNull();

    // A stale retry aimed at the already queued row is not acknowledged.
    await expect(retryEvaluation(userId, sessionId)).resolves.toBe(false);

    // Neither is one aimed at a completed evaluation.
    await db.interviewEvaluation.update({
      where: { sessionId },
      data: {
        evaluationStatus: "completed",
        completedAt: new Date(),
        interviewSummary: "done",
      },
    });
    await expect(retryEvaluation(userId, sessionId)).resolves.toBe(false);
    row = await db.interviewEvaluation.findUniqueOrThrow({ where: { sessionId } });
    expect(row.evaluationStatus).toBe("completed");
    expect(row.interviewSummary).toBe("done");
  });
});
