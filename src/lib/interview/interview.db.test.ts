import { randomBytes } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { db as sharedDb } from "@/lib/db";
import { createProviderConfiguration } from "@/lib/providers/config";
import { hashInvitationToken } from "./invitation-token";
import { resolveInvitation } from "./invitations";
import { editInterviewDetails } from "./scheduling";
import {
  createInterviewSession,
  createRoomStore,
  endInterviewSession,
  getOwnInterviewTranscript,
  INTERVIEWER_PROMPT_VERSION,
  InterviewError,
  listActiveInterviewCategories,
  startInterviewSession,
  submitTypedTurn,
  TURN_LEASE_TTL_MS,
} from "./service";
import {
  CandidateRolledBackError,
  TurnLeaseLostError,
  UnitConflictError,
} from "./unit-conflict";
import {
  legacyReplyIdempotencyKey,
  replyIdempotencyKey,
} from "./reply-key";

const planMock = vi.hoisted(() =>
  vi.fn(
    async (
      _userId: string,
      input: { questionCount?: number | null; techStack?: string[] | null },
    ) =>
      Array.from(
        { length: input.questionCount ?? 6 },
        (_, index) => `Planned ${index + 1}?`,
      ),
  ),
);
vi.mock("./question-plan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./question-plan")>();
  return { ...actual, generateQuestionPlanForUser: planMock };
});

/**
 * Integration tests for the typed vertical slice (backlog slice 7) against
 * the dedicated TEST_DATABASE_URL database (docs/TESTING.md). Skipped when
 * the variable is unset so `pnpm test` stays hermetic.
 *
 * Categories are created per test: the suite truncates the tables it
 * touches, so it never depends on (nor destroys) the migration-seeded
 * reference data.
 */

const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

const TABLES = [
  `"user_account"`,
  `"user_provider_configuration"`,
  `"interview_category"`,
  `"interview_session"`,
  `"conversation_message"`,
];

let db: PrismaClient;

d("interview session service (integration)", () => {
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
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  let userSeq = 0;
  async function createUser(): Promise<string> {
    const account = await db.userAccount.create({
      data: {
        email: `interview-${Date.now().toString(36)}-${++userSeq}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });
    return account.userId;
  }

  async function createCategory(code = "general", name = "General"): Promise<string> {
    const category = await db.interviewCategory.create({
      data: { categoryCode: code, categoryName: name, displayOrder: 1 },
    });
    return category.categoryId;
  }

  /**
   * Custom mode requires all three capabilities configured AND validated.
   * Keep this helper as the single setup path so every session-creation test
   * still exercises the normal ready state.
   */
  async function createLlmConfig(userId: string): Promise<void> {
    for (const capabilities of [
      { llm: { modelId: "test-model-1" } },
      { asr: { modelId: "test-asr-1" } },
      { tts: { modelId: "test-tts-1" } },
    ]) {
      await createProviderConfiguration(userId, {
        providerType: "custom",
        providerName: "test-endpoint",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-plaintext-secret",
        capabilities,
      });
    }
    // Probe results are normally written by the capability probe; set them
    // directly here because this helper only needs the ready state.
    await db.userProviderConfiguration.updateMany({
      where: { userId },
      data: { credentialStatus: "valid" },
    });
  }

  const setupInput = (categoryId: string) => ({
    jobRole: "Backend Engineer",
    jobDescription: "Build REST APIs.",
    categoryId,
    evaluationMode: "balanced",
    runtimeMode: "custom",
  });

  async function createStartedSession(userId: string): Promise<{
    sessionId: string;
    categoryId: string;
  }> {
    await createLlmConfig(userId);
    const categoryId = await createCategory();
    const session = await createInterviewSession(userId, setupInput(categoryId));
    await startInterviewSession(userId, session.sessionId);
    return { sessionId: session.sessionId, categoryId };
  }

  it("lists active categories ordered by display order", async () => {
    await db.interviewCategory.create({
      data: { categoryCode: "technical", categoryName: "Technical", displayOrder: 2 },
    });
    const general = await db.interviewCategory.create({
      data: { categoryCode: "general", categoryName: "General", displayOrder: 1 },
    });
    await db.interviewCategory.create({
      data: { categoryCode: "retired", categoryName: "Retired", isActive: false, displayOrder: 0 },
    });

    const categories = await listActiveInterviewCategories();
    expect(categories.map((c) => c.categoryCode)).toEqual(["general", "technical"]);
    expect(categories[0]!.categoryId).toBe(general.categoryId);
  });

  it("creates a session with snapshot fields and a key-free provider route", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();

    const session = await createInterviewSession(userId, setupInput(categoryId));
    expect(session.status).toBe("scheduled");
    // Each scheduled interview carries a ready-to-share, working invitation.
    expect(session.invitation.path).toBe(`/interview/${session.invitation.token}`);
    const resolved = await resolveInvitation(session.invitation.token);
    expect(resolved).toMatchObject({ sessionId: session.sessionId, status: "scheduled" });
    const storedRow = await db.interviewSession.findUniqueOrThrow({ where: { sessionId: session.sessionId } });
    expect(storedRow.invitationTokenHash).toBe(hashInvitationToken(session.invitation.token));
    expect(session.startedAt).toBeNull();
    expect(session.categoryCodeSnapshot).toBe("general");
    expect(session.categoryNameSnapshot).toBe("General");
    expect(session.evaluationMode).toBe("balanced");
    expect(session.runtimeMode).toBe("custom");
    expect(session.interviewerPromptVersion).toBe(INTERVIEWER_PROMPT_VERSION);

    // The snapshot identifies the route but never carries the credential.
    const snapshot = session.providerRouteSnapshot;
    expect(Object.keys(snapshot).sort()).toEqual([
      "baseUrl",
      "capability",
      "modelId",
      "providerName",
      "providerType",
    ]);
    expect(snapshot.modelId).toBe("test-model-1");

    const row = await db.interviewSession.findUnique({ where: { sessionId: session.sessionId } });
    expect(row?.providerRouteSnapshot).toBeTruthy();
  });

  it("creates the manual setup's fixed question plan when requested", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();

    const session = await createInterviewSession(
      userId,
      { ...setupInput(categoryId), questionCount: 4 },
      "manual-plan-key",
      { withQuestionPlan: true },
    );
    const plan = await db.interviewPlannedQuestion.findMany({
      where: { sessionId: session.sessionId },
      orderBy: { questionNumber: "asc" },
      select: { questionNumber: true, questionText: true },
    });
    expect(plan).toEqual([
      { questionNumber: 1, questionText: "Planned 1?" },
      { questionNumber: 2, questionText: "Planned 2?" },
      { questionNumber: 3, questionText: "Planned 3?" },
      { questionNumber: 4, questionText: "Planned 4?" },
    ]);
  });

  it("regenerates the fixed plan when the editable details change", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();
    const session = await createInterviewSession(
      userId,
      { ...setupInput(categoryId), questionCount: 4 },
      "edit-plan-key",
      { withQuestionPlan: true },
    );

    await editInterviewDetails(userId, session.sessionId, {
      jobRole: "Platform Engineer",
      jobDescription: "Operate reliable services.",
      experienceLevel: "Senior",
      techStack: ["Go"],
      questionCount: 2,
      evaluationMode: "rigorous",
      category: "general",
    });
    const plan = await db.interviewPlannedQuestion.findMany({
      where: { sessionId: session.sessionId },
      orderBy: { questionNumber: "asc" },
      select: { questionText: true },
    });
    expect(plan.map((row) => row.questionText)).toEqual(["Planned 1?", "Planned 2?"]);
    const stored = await db.interviewSession.findUniqueOrThrow({
      where: { sessionId: session.sessionId },
    });
    expect(stored.jobRole).toBe("Platform Engineer");
    expect(stored.questionCount).toBe(2);

    // A later edit that omits techStack keeps the stored topics, so the
    // regenerated plan must be generated from those same topics.
    await editInterviewDetails(userId, session.sessionId, {
      jobRole: "Platform Engineer",
      jobDescription: "Operate reliable services.",
      experienceLevel: "Senior",
      questionCount: 3,
      evaluationMode: "balanced",
      category: "general",
    });
    expect(planMock.mock.calls.at(-1)?.[1]).toMatchObject({
      techStack: ["Go"],
      questionCount: 3,
    });
    const afterSecondEdit = await db.interviewSession.findUniqueOrThrow({
      where: { sessionId: session.sessionId },
    });
    expect(afterSecondEdit.techStack).toEqual(["Go"]);
  });

  // Kept from the runtime batch: realtime-only sessions are still supported.
  it("creates a realtime session with only a realtime agent configured", async () => {
    const userId = await createUser();
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-plaintext-secret",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    // A realtime interview only launches on a probed credential.
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: realtime.userProviderConfigurationId },
      data: { credentialStatus: "valid" },
    });
    const categoryId = await createCategory();

    const session = await createInterviewSession(userId, {
      ...setupInput(categoryId),
      runtimeMode: "preset_realtime",
    });
    expect(session.runtimeMode).toBe("preset_realtime");
    expect(session.providerRouteSnapshot).toMatchObject({
      capability: "realtime",
      modelId: "gemini-3.8-live-extended-thinking",
    });
  });

  it("uses the setup form's runtime choice instead of the account default", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-plaintext-secret",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: realtime.userProviderConfigurationId },
      data: { credentialStatus: "valid" },
    });
    await db.userAccount.update({
      where: { userId },
      data: { activeRuntimeMode: "realtime" },
    });
    const categoryId = await createCategory();

    const session = await createInterviewSession(userId, setupInput(categoryId));

    expect(session.runtimeMode).toBe("custom");
    expect(session.providerRouteSnapshot).toMatchObject({
      capability: "llm",
      modelId: "test-model-1",
    });
  });

  it("fails session creation when no enabled LLM-capable provider exists", async () => {
    const userId = await createUser();
    const categoryId = await createCategory();
    await expect(createInterviewSession(userId, setupInput(categoryId))).rejects.toMatchObject({
      code: "provider_route_missing",
    });
    expect(await db.interviewSession.count()).toBe(0);
  });

  it("rejects unknown or inactive categories at creation", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    await expect(
      createInterviewSession(userId, setupInput("11111111-1111-4111-8111-111111111111")),
    ).rejects.toMatchObject({ code: "invalid_input" });

    const inactive = await db.interviewCategory.create({
      data: { categoryCode: "off", categoryName: "Off", isActive: false },
    });
    await expect(
      createInterviewSession(userId, setupInput(inactive.categoryId)),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("replays an idempotent creation instead of creating a duplicate", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();

    const first = await createInterviewSession(userId, setupInput(categoryId), "create-1");
    const replay = await createInterviewSession(userId, setupInput(categoryId), "create-1");

    expect(replay.sessionId).toBe(first.sessionId);
    expect(replay.invitation.token).not.toBe(first.invitation.token);
    expect(await db.interviewSession.count({ where: { userId } })).toBe(1);
  });

  it("replays an existing creation after its category is deactivated", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();

    const first = await createInterviewSession(userId, setupInput(categoryId), "create-2");
    await db.interviewCategory.update({
      where: { categoryId },
      data: { isActive: false },
    });

    const replay = await createInterviewSession(userId, setupInput(categoryId), "create-2");
    expect(replay.sessionId).toBe(first.sessionId);
    expect(await db.interviewSession.count({ where: { userId } })).toBe(1);
  });

  it("deduplicates concurrent creation with the same idempotency key", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();

    const [first, second] = await Promise.all([
      createInterviewSession(userId, setupInput(categoryId), "create-3"),
      createInterviewSession(userId, setupInput(categoryId), "create-3"),
    ]);

    expect(second.sessionId).toBe(first.sessionId);
    expect(await db.interviewSession.count({ where: { userId } })).toBe(1);
  });

  it("refuses a candidate row once the interview is completed", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    await store.complete(sessionId);
    await expect(
      store.appendCandidate(sessionId, "late answer", undefined, null),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(await db.conversationMessage.count({ where: { sessionId } })).toBe(0);
  });

  it("accepts a candidate row while active and completes afterwards", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const appended = await store.appendCandidate(sessionId, "answer", undefined, null);
    expect(appended.created).toBe(true);
    expect(await store.complete(sessionId)).toBe("completed");
    // A later terminal turn that loses to this completion is still terminal.
    expect(await store.complete(sessionId)).toBe("already_completed");

    const row = await db.interviewSession.findUniqueOrThrow({ where: { sessionId } });
    expect(row.status).toBe("completed");
    expect(await db.conversationMessage.count({ where: { sessionId } })).toBe(1);
  });

  it("refuses completion when a later candidate answer exists", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const first = await store.appendCandidate(sessionId, "answer 1", undefined, null);
    await store.appendCandidate(sessionId, "answer 2", undefined, null);

    expect(
      await store.complete(sessionId, {
        afterCandidateSequence: first.entry.sequenceNumber,
      }),
    ).toBe("superseded");
    const row = await db.interviewSession.findUniqueOrThrow({ where: { sessionId } });
    expect(row.status).toBe("active");
  });

  it("refuses completion when a later interviewer follow-up exists", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    const candidate = await store.appendCandidate(sessionId, "answer", "candidate-1", unitId);
    await store.appendInterviewer(sessionId, "follow up", "follow_up_question", unitId);

    // An unanswered follow-up is a newer question: the closing turn is stale.
    expect(
      await store.complete(sessionId, {
        afterCandidateSequence: candidate.entry.sequenceNumber,
      }),
    ).toBe("superseded");
    expect(
      (await db.interviewSession.findUniqueOrThrow({ where: { sessionId } })).status,
    ).toBe("active");
  });

  it("completes when the later row is a closing acknowledgement", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    const candidate = await store.appendCandidate(sessionId, "answer", "candidate-1", unitId);
    await store.appendInterviewer(sessionId, "Thanks!", "acknowledgement", unitId);

    // A legitimate closing acknowledgement does not supersede completion.
    expect(
      await store.complete(sessionId, {
        afterCandidateSequence: candidate.entry.sequenceNumber,
      }),
    ).toBe("completed");
  });

  it("rechecks a saved reply under the lock before rejecting a closed unit", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer", undefined, unitId);
    // Another instance saves this reply while the unit is still open.
    const saved = await store.appendInterviewer(
      sessionId,
      "saved by another instance",
      "follow_up_question",
      unitId,
      "reply-locked",
    );
    expect(saved.created).toBe(true);
    // A realtime writer opens Q2 and closes the answered unit before this
    // turn takes the session-row lock.
    await store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);

    // Simulate the initial idempotency lookup missing the reply that was
    // already saved. The under-lock recheck must still find it and return it
    // before the closed-unit check runs. The service uses the shared `db`
    // delegate, not this suite's client, so the spy targets the shared one.
    // Only the first (unlocked) lookup is forced to miss; the locked recheck
    // reads the real row.
    const lookupSpy = vi
      .spyOn(sharedDb.conversationMessage, "findFirst")
      .mockResolvedValueOnce(null);

    try {
      const reused = await store.appendInterviewer(
        sessionId,
        "late follow-up",
        "follow_up_question",
        unitId,
        "reply-locked",
        unitId,
      );
      // The spy only intercepts the unlocked lookup; the under-lock recheck
      // runs on the transaction client. Missing the forced miss would leave the
      // real reply row found before the transaction and never exercise the lock.
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(reused.created).toBe(false);
      expect(reused.entry.contentText).toBe("saved by another instance");
    } finally {
      lookupSpy.mockRestore();
    }

    expect(
      await db.conversationMessage.count({
        where: { sessionId, contentText: "saved by another instance" },
      }),
    ).toBe(1);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, contentText: "late follow-up" },
      }),
    ).toBe(0);
  });

  it("returns a locked keyed reply even after the interview completed", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-primary");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    const saved = await store.appendInterviewer(
      sessionId,
      "saved follow-up",
      "follow_up_question",
      unitId,
      "reply-locked",
    );
    expect(saved.created).toBe(true);
    await store.complete(sessionId);

    // The unlocked lookup misses, so the under-lock recheck decides. The reply
    // already exists and is the idempotent outcome even though a completion
    // landed before the recheck; the status check must not run first.
    const lookupSpy = vi
      .spyOn(sharedDb.conversationMessage, "findFirst")
      .mockResolvedValueOnce(null);
    try {
      const reused = await store.appendInterviewer(
        sessionId,
        "late follow-up",
        "follow_up_question",
        unitId,
        "reply-locked",
        unitId,
      );
      // Only the unlocked lookup on the shared delegate is intercepted.
      expect(lookupSpy).toHaveBeenCalledTimes(1);
      expect(reused.created).toBe(false);
      expect(reused.entry.contentText).toBe("saved follow-up");
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it("returns a locked keyed primary reply even after the interview completed", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const first = await store.appendInterviewerWithNewUnit(
      sessionId,
      "Q1?",
      0,
      "reply-primary",
    );
    expect(first.created).toBe(true);
    await store.complete(sessionId);

    // The under-lock key lookup precedes the active-status check: replaying an
    // already-stored question is idempotent even after completion, and it must
    // not open a second unit.
    const reused = await store.appendInterviewerWithNewUnit(
      sessionId,
      "different text",
      0,
      "reply-primary",
    );
    expect(reused.created).toBe(false);
    expect(reused.entry.contentText).toBe("Q1?");
    expect(reused.entry.assessmentUnitId).toBe(first.entry.assessmentUnitId);
    expect(await db.interviewAssessmentUnit.count({ where: { sessionId } })).toBe(1);
  });

  it("preserves an answered candidate when the rollback sees a stored reply", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer", "candidate-1", unitId);
    await store.appendInterviewer(
      sessionId,
      "saved reply",
      "follow_up_question",
      unitId,
      "reply-1",
    );

    // A reply already under this turn's key wins over the rollback: the
    // answered candidate is preserved so its turn can be replayed.
    expect(
      await store.rollbackCandidate(sessionId, "candidate-1", { unlessReplyKey: "reply-1" }),
    ).toBe(false);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "candidate-1" },
      }),
    ).toBe(1);

    // An unanswered candidate with no stored reply is still rolled back, while
    // the answered candidate above stays intact.
    await store.appendCandidate(sessionId, "unanswered", "candidate-2", unitId);
    expect(
      await store.rollbackCandidate(sessionId, "candidate-2", { unlessReplyKey: "reply-2" }),
    ).toBe(true);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "candidate-1" },
      }),
    ).toBe(1);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "candidate-2" },
      }),
    ).toBe(0);
  });

  it("fences rollback on the current turn lease", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();
    await store.appendCandidate(sessionId, "unanswered", "candidate-fenced", null);

    const first = await store.claimTurnLease(sessionId);
    await store.releaseTurnLease(sessionId, first!);
    const second = await store.claimTurnLease(sessionId);
    expect(second).not.toBe(first);

    await expect(
      store.rollbackCandidate(sessionId, "candidate-fenced", {
        turnToken: first!,
        unlessReplyKey: "reply-fenced",
      }),
    ).rejects.toBeInstanceOf(TurnLeaseLostError);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "candidate-fenced" },
      }),
    ).toBe(1);

    expect(
      await store.rollbackCandidate(sessionId, "candidate-fenced", {
        turnToken: second!,
        unlessReplyKey: "reply-fenced",
      }),
    ).toBe(true);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "candidate-fenced" },
      }),
    ).toBe(0);
  });

  it("keeps reply and candidate key namespaces disjoint", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const candidateKey = "candidate-a";
    const replyKey = replyIdempotencyKey(candidateKey);
    // A legacy reply key was a bare 64-hex digest, which is also a valid client
    // candidate key. A candidate choosing that value must not collide with the
    // reply row (and must never be returned as a reply, or vice versa).
    const collidingCandidateKey = legacyReplyIdempotencyKey(candidateKey);
    expect(collidingCandidateKey).toMatch(/^[a-f0-9]{64}$/);

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer A", candidateKey, unitId);
    await store.appendInterviewer(
      sessionId,
      "reply A",
      "follow_up_question",
      unitId,
      replyKey,
      unitId,
      { candidateIdempotencyKey: candidateKey, terminalDecision: false },
    );
    await store.appendCandidate(sessionId, "answer B", collidingCandidateKey, unitId);

    expect((await store.findCandidateByKey(sessionId, collidingCandidateKey))?.contentText).toBe(
      "answer B",
    );
    expect((await store.findReplyByKey(sessionId, replyKey))?.contentText).toBe("reply A");
    // Speaker-aware lookups never surface the other speaker's row under the
    // colliding key.
    expect(await store.findReplyByKey(sessionId, collidingCandidateKey)).toBeNull();
    expect(await store.findCandidateByKey(sessionId, replyKey)).toBeNull();
  });

  it("does not replay a realtime interviewer line aliased to a legacy reply digest", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");

    const candidateKey = "candidate-realtime";
    const forgedKey = legacyReplyIdempotencyKey(candidateKey);
    // Realtime client ids may be bare 64-hex digests: the client pre-writes an
    // interviewer line under the digest, then submits the typed answer. That row
    // must not be replayed as this turn's typed reply.
    await store.appendRealtimeMessage(sessionId, {
      speaker: "interviewer",
      contentText: "client-written line",
      clientId: forgedKey,
    });
    const candidate = await store.appendCandidate(
      sessionId,
      "typed answer",
      candidateKey,
      unitId,
    );
    expect(
      await store.findReplyByKey(
        sessionId,
        replyIdempotencyKey(candidateKey),
        candidate.entry.sequenceNumber,
      ),
    ).toBeNull();

    // A genuine bare-digest reply written directly after its answer still
    // replays, so pre-prefix history stays readable.
    const legacyKey = "candidate-legacy";
    const legacyCandidate = await store.appendCandidate(sessionId, "legacy answer", legacyKey, unitId);
    await store.appendInterviewer(
      sessionId,
      "legacy reply",
      "follow_up_question",
      unitId,
      legacyReplyIdempotencyKey(legacyKey),
      unitId,
      { candidateIdempotencyKey: legacyKey, terminalDecision: false },
    );
    expect(
      (
        await store.findReplyByKey(
          sessionId,
          replyIdempotencyKey(legacyKey),
          legacyCandidate.entry.sequenceNumber,
        )
      )?.contentText,
    ).toBe("legacy reply");
    // Without the answer's position the legacy alias is not trusted.
    expect(await store.findReplyByKey(sessionId, replyIdempotencyKey(legacyKey))).toBeNull();
  });

  it("preserves a candidate answered by a pre-prefix bare-digest reply", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");

    const candidateKey = "candidate-pre-prefix";
    const answered = await store.appendCandidate(sessionId, "answered", candidateKey, unitId);
    await store.appendInterviewer(
      sessionId,
      "legacy reply",
      "follow_up_question",
      unitId,
      legacyReplyIdempotencyKey(candidateKey),
      unitId,
      { candidateIdempotencyKey: candidateKey, terminalDecision: false },
    );

    // Rollback takes the reply key in its new (prefixed) form; the stored row
    // predates the prefix, so preservation must recognise the bare alias at the
    // candidate's immediate successor position.
    expect(
      await store.rollbackCandidate(sessionId, candidateKey, {
        unlessReplyKey: replyIdempotencyKey(candidateKey),
        candidateSequenceNumber: answered.entry.sequenceNumber,
      }),
    ).toBe(false);
    expect((await store.findCandidateByKey(sessionId, candidateKey))?.contentText).toBe("answered");

    // Control: without a saved reply the same rollback removes the candidate.
    const unansweredKey = "candidate-unanswered";
    const unanswered = await store.appendCandidate(sessionId, "unanswered", unansweredKey, unitId);
    expect(
      await store.rollbackCandidate(sessionId, unansweredKey, {
        unlessReplyKey: replyIdempotencyKey(unansweredKey),
        candidateSequenceNumber: unanswered.entry.sequenceNumber,
      }),
    ).toBe(true);
    expect(await store.findCandidateByKey(sessionId, unansweredKey)).toBeNull();
  });

  it("ignores a bare-digest interviewer row written before the candidate", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");

    const candidateKey = "candidate-not-yet-answered";
    // A realtime client can write an interviewer line under the bare legacy
    // digest form before the typed answer is stored. That earlier row is not the
    // candidate's reply and must not block its rollback.
    await store.appendInterviewer(
      sessionId,
      "earlier client line",
      "follow_up_question",
      unitId,
      legacyReplyIdempotencyKey(candidateKey),
      unitId,
    );
    const candidate = await store.appendCandidate(sessionId, "answer", candidateKey, unitId);

    expect(
      await store.rollbackCandidate(sessionId, candidateKey, {
        unlessReplyKey: replyIdempotencyKey(candidateKey),
        candidateSequenceNumber: candidate.entry.sequenceNumber,
      }),
    ).toBe(true);
    expect(await store.findCandidateByKey(sessionId, candidateKey)).toBeNull();
  });

  it("refuses a follow-up once its assessment unit is no longer open", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer", undefined, unitId);
    const kept = await store.appendInterviewer(
      sessionId,
      "kept follow-up",
      "follow_up_question",
      unitId,
      "reply-keep",
      unitId,
    );
    expect(kept.created).toBe(true);

    // A later question closes the unit this turn answered.
    await store.appendInterviewerWithNewUnit(sessionId, "Q2?", 1);

    // An existing key is reused before the unit check, so its saved row wins.
    const reused = await store.appendInterviewer(
      sessionId,
      "different text",
      "follow_up_question",
      unitId,
      "reply-keep",
      unitId,
    );
    expect(reused.created).toBe(false);
    expect(reused.entry.contentText).toBe("kept follow-up");

    // A new reply cannot attach to the closed unit.
    await expect(
      store.appendInterviewer(
        sessionId,
        "late follow-up",
        "follow_up_question",
        unitId,
        "reply-late",
        unitId,
      ),
    ).rejects.toBeInstanceOf(UnitConflictError);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, contentText: "late follow-up" },
      }),
    ).toBe(0);
  });

  it("rejects a second open assessment unit for the same session", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    await store.openUnit(sessionId, 1);
    // Different unit number, so only the partial unique index can reject this.
    await expect(store.openUnit(sessionId, 2)).rejects.toBeInstanceOf(UnitConflictError);
    expect(
      await db.interviewAssessmentUnit.count({ where: { sessionId, status: "open" } }),
    ).toBe(1);
  });

  it("rejects a primary question generated from a stale primary-question count", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const first = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0);
    expect(first.entry.messageKind).toBe("primary_question");
    expect(first.entry.assessmentUnitId).not.toBeNull();

    // The second turn generated from a zero-primary snapshot: another question
    // already exists, so it must not open a second first unit.
    await expect(
      store.appendInterviewerWithNewUnit(sessionId, "Q1 again?", 0),
    ).rejects.toBeInstanceOf(UnitConflictError);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, messageKind: "primary_question" },
      }),
    ).toBe(1);
    expect(await db.interviewAssessmentUnit.count({ where: { sessionId } })).toBe(1);
  });

  it("runs the lifecycle scheduled → active → completed with timestamps", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();
    const session = await createInterviewSession(userId, setupInput(categoryId));

    const started = await startInterviewSession(userId, session.sessionId);
    expect(started.status).toBe("active");
    expect(started.startedAt).not.toBeNull();
    expect(started.completedAt).toBeNull();

    const ended = await endInterviewSession(userId, session.sessionId);
    expect(ended.status).toBe("completed");
    expect(ended.completedAt).not.toBeNull();

    // FR-INTERVIEW-011: a repeated end request is idempotent — it returns the
    // stored completion instead of creating a second completion event.
    const repeated = await endInterviewSession(userId, session.sessionId);
    expect(repeated.status).toBe("completed");
    expect(repeated.completedAt).toBe(ended.completedAt);
  });

  it("enforces the state machine: no double start, no end before start", async () => {
    const userId = await createUser();
    await createLlmConfig(userId);
    const categoryId = await createCategory();
    const session = await createInterviewSession(userId, setupInput(categoryId));

    await expect(submitTypedTurn(userId, session.sessionId, {
      contentText: "early",
      inputMode: "text",
    })).rejects.toMatchObject({ code: "invalid_state" });

    await expect(endInterviewSession(userId, session.sessionId)).rejects.toMatchObject({
      code: "invalid_state",
    });

    await startInterviewSession(userId, session.sessionId);
    await expect(startInterviewSession(userId, session.sessionId)).rejects.toMatchObject({
      code: "invalid_state",
    });

    await endInterviewSession(userId, session.sessionId);
    await expect(
      submitTypedTurn(userId, session.sessionId, { contentText: "late", inputMode: "text" }),
    ).rejects.toMatchObject({ code: "invalid_state" });
  });

  it("persists typed turns chronologically and returns the transcript", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);

    const first = await submitTypedTurn(userId, sessionId, {
      contentText: "First response.",
      inputMode: "text",
    });
    expect(first.created).toBe(true);
    expect(first.message.sequenceNumber).toBe(1);
    expect(first.message.speakerType).toBe("candidate");
    expect(first.message.messageKind).toBe("candidate_response");
    expect(first.message.candidateInputMode).toBe("text");

    const second = await submitTypedTurn(userId, sessionId, {
      contentText: "Second response.",
      inputMode: "text",
    });
    expect(second.message.sequenceNumber).toBe(2);

    const transcript = await getOwnInterviewTranscript(userId, sessionId);
    expect(transcript.messages.map((m) => m.contentText)).toEqual([
      "First response.",
      "Second response.",
    ]);
    expect(transcript.messages.map((m) => m.sequenceNumber)).toEqual([1, 2]);
    expect(transcript.session.status).toBe("active");
  });

  it("a retried submission with the same idempotency key returns the original message", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);

    const original = await submitTypedTurn(userId, sessionId, {
      contentText: "Only once.",
      inputMode: "text",
      idempotencyKey: "turn-1",
    });
    const retried = await submitTypedTurn(userId, sessionId, {
      contentText: "Only once.",
      inputMode: "text",
      idempotencyKey: "turn-1",
    });

    expect(retried.created).toBe(false);
    expect(retried.message.messageId).toBe(original.message.messageId);
    expect(await db.conversationMessage.count({ where: { sessionId } })).toBe(1);
  });

  it("different idempotency keys create distinct turns with rising sequences", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);

    await submitTypedTurn(userId, sessionId, {
      contentText: "one", inputMode: "text", idempotencyKey: "a1",
    });
    const second = await submitTypedTurn(userId, sessionId, {
      contentText: "two", inputMode: "text", idempotencyKey: "b2",
    });
    expect(second.created).toBe(true);
    expect(second.message.sequenceNumber).toBe(2);
  });

  it("session ownership is scoped: foreign sessions look like missing ones", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    await createLlmConfig(outsider);
    const { sessionId } = await createStartedSession(owner);

    await expect(getOwnInterviewTranscript(outsider, sessionId)).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      submitTypedTurn(outsider, sessionId, { contentText: "hi", inputMode: "text" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(endInterviewSession(outsider, sessionId)).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("rejects malformed turn payloads without writing rows", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);

    await expect(
      submitTypedTurn(userId, sessionId, { contentText: "", inputMode: "text" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      submitTypedTurn(userId, sessionId, { contentText: "ok", inputMode: "text", extra: true }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await db.conversationMessage.count({ where: { sessionId } })).toBe(0);
  });

  it("keeps InterviewError distinct with stable codes", () => {
    const error = new InterviewError("invalid_state", "nope");
    expect(error.name).toBe("InterviewError");
    expect(error.code).toBe("invalid_state");
  });

  it("refuses a new reply once its candidate was rolled back", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer", "candidate-1", unitId);
    expect(await store.rollbackCandidate(sessionId, "candidate-1")).toBe(true);

    // The newer turn rolled this candidate back after this turn read the
    // transcript. A reply inserted now would orphan the answer.
    await expect(
      store.appendInterviewer(
        sessionId,
        "orphan reply",
        "follow_up_question",
        unitId,
        "reply-1",
        unitId,
        { candidateIdempotencyKey: "candidate-1" },
      ),
    ).rejects.toBeInstanceOf(CandidateRolledBackError);
    expect(
      await db.conversationMessage.count({
        where: { sessionId, idempotencyKey: "reply-1" },
      }),
    ).toBe(0);
  });

  it("persists the terminal decision on the reply and returns it to a fresh store", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const q1 = await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1");
    const unitId = q1.entry.assessmentUnitId;
    if (!unitId) throw new Error("expected an assessment unit");
    await store.appendCandidate(sessionId, "answer", "candidate-1", unitId);
    const saved = await store.appendInterviewer(
      sessionId,
      "Thanks for your time.",
      "acknowledgement",
      unitId,
      "reply-terminal",
      unitId,
      { candidateIdempotencyKey: "candidate-1", terminalDecision: true },
    );
    expect(saved.entry.terminalDecision).toBe(true);

    // A fresh store has no in-process decision cache: the row itself must carry
    // the decision across a restart.
    const fresh = createRoomStore();
    const stored = await fresh.findReplyByKey(sessionId, "reply-terminal");
    expect(stored?.terminalDecision).toBe(true);
    expect(
      (await fresh.messages(sessionId)).find((message) => message.contentText === "Thanks for your time.")
        ?.terminalDecision,
    ).toBe(true);
  });

  it("fences replies, candidates and completion on the session turn lease", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const token = await store.claimTurnLease(sessionId);
    expect(token).toBeTruthy();
    // A live lease makes the second turn retryable.
    expect(await store.claimTurnLease(sessionId)).toBeNull();
    await expect(store.assertTurnLease(sessionId, "stale-token")).rejects.toBeInstanceOf(
      TurnLeaseLostError,
    );

    await store.appendInterviewerWithNewUnit(sessionId, "Q1?", 0, "reply-q1", {
      turnToken: token!,
    });
    await expect(
      store.appendCandidate(sessionId, "stale answer", "candidate-stale", null, {
        turnToken: "stale-token",
      }),
    ).rejects.toBeInstanceOf(TurnLeaseLostError);
    await expect(
      store.complete(sessionId, { turnToken: "stale-token" }),
    ).rejects.toBeInstanceOf(TurnLeaseLostError);
    expect(
      (await db.interviewSession.findUniqueOrThrow({ where: { sessionId } })).status,
    ).toBe("active");

    // A stale release must not clear the current owner's lease.
    await store.releaseTurnLease(sessionId, "stale-token");
    await store.assertTurnLease(sessionId, token!);

    // An expired lease is taken over; the old owner can no longer write.
    await db.interviewSession.update({
      where: { sessionId },
      data: { turnStartedAt: new Date(Date.now() - TURN_LEASE_TTL_MS - 1) },
    });
    const takeover = await store.claimTurnLease(sessionId);
    expect(takeover).toBeTruthy();
    await expect(store.assertTurnLease(sessionId, token!)).rejects.toBeInstanceOf(
      TurnLeaseLostError,
    );
    await store.releaseTurnLease(sessionId, takeover!);
    expect(await store.claimTurnLease(sessionId)).toBeTruthy();
  });

  it("uses the database clock so application skew cannot expire a live lease", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    const realNow = Date.now();
    const token = await store.claimTurnLease(sessionId);
    expect(token).toBeTruthy();

    // Skew the WHOLE application Date (constructor and Date.now), far ahead of
    // the database. Expiry must still be decided in SQL, and a renewal that
    // regressed to either `new Date()` or the app clock must be caught by the
    // database-time comparison below.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(realNow + TURN_LEASE_TTL_MS + 60_000);
    try {
      // An older but still-inside-TTL timestamp makes a no-op "renewal"
      // observable: the stored value must move forward, not stay put. Seed it
      // from PostgreSQL time so an application clock behind the database cannot
      // make the lease look expired before renewal is exercised.
      const [staleClock] = await db.$queryRaw<Array<{ now_ms: bigint }>>`
        SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
      `;
      const staleRenewalAt = new Date(Number(staleClock.now_ms) - 30_000);
      await db.interviewSession.update({
        where: { sessionId },
        data: { turnStartedAt: staleRenewalAt },
      });
      expect(await store.claimTurnLease(sessionId)).toBeNull();
      // assertTurnLease renews the lease; renew on the DB clock, not the app's.
      await expect(store.assertTurnLease(sessionId, token!)).resolves.toBeUndefined();

      const [clock] = await db.$queryRaw<Array<{ now_ms: bigint }>>`
        SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS now_ms
      `;
      const dbNow = Number(clock.now_ms);
      const session = await db.interviewSession.findUniqueOrThrow({ where: { sessionId } });
      const renewedAt = session.turnStartedAt!.getTime();
      expect(renewedAt).toBeGreaterThan(staleRenewalAt.getTime());
      expect(renewedAt).toBeGreaterThanOrEqual(dbNow - 60_000);
      // The skewed app clock is 180s ahead, so a `new Date()` renewal fails here.
      expect(renewedAt).toBeLessThanOrEqual(dbNow + 5_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("samples the lease clock after the session lock so lock wait is not lease age", async () => {
    const userId = await createUser();
    const { sessionId } = await createStartedSession(userId);
    const store = createRoomStore();

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    // Hold the session row the way a competing write does, so the claim's own
    // `SELECT ... FOR UPDATE` has to wait.
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "interview_session" WHERE "session_id" = ${sessionId}::uuid FOR UPDATE`;
      signalLocked();
      await lockHeld;
    });
    await locked;

    const claimStartedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const pendingClaim = store.claimTurnLease(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    releaseLock();
    const token = await pendingClaim;
    await holder;

    expect(token).toBeTruthy();
    const session = await db.interviewSession.findUniqueOrThrow({ where: { sessionId } });
    // The renewal timestamp is sampled after the lock is granted. With
    // transaction-start `now()` it would be only ~150ms after claimStartedAt;
    // the lock is held for ~400ms more, so the lease must be younger than that.
    const age = session.turnStartedAt!.getTime() - claimStartedAt;
    expect(age).toBeGreaterThanOrEqual(300);
    expect(age).toBeLessThan(10_000);
  });
});
