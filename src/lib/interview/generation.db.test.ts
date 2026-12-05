import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";

const dispatchMock = vi.hoisted(() =>
  vi.fn((...args: unknown[]) => {
    void args;
    return Promise.resolve(true);
  }),
);
vi.mock("@/lib/livekit/env", () => ({
  getLiveKitConfig: () => ({ url: "wss://example.livekit.cloud", apiKey: "key", apiSecret: "secret" }),
}));
vi.mock("@/lib/interview/livekit-token", () => ({
  mintParticipantToken: vi.fn(async () => ({ url: "wss://example.livekit.cloud", token: "jwt" })),
}));
vi.mock("@/lib/interview/livekit-dispatch", () => ({
  dispatchGeneratorAgent: dispatchMock,
  AIMIS_AGENT_NAME: "aimis-agent",
}));
const planMock = vi.hoisted(() =>
  vi.fn(async () => ["Planned one?", "Planned two?", "Planned three?", "Planned four?", "Planned five?"]),
);
vi.mock("@/lib/interview/question-plan", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/question-plan")>();
  return { ...actual, generateQuestionPlanForUser: planMock };
});

import { createProviderConfiguration, setActiveRuntimeMode } from "@/lib/providers/config";
import {
  completeGeneration,
  confirmGeneration,
  GenerationError,
  getGeneration,
  postCaption,
  startGeneration,
} from "./generation";
import { resolveInvitation, revokeInvitation } from "./invitations";

const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

async function makeUser(): Promise<string> {
  const account = await db.userAccount.create({
    data: {
      email: `voice-gen-${randomUUID()}@example.com`,
      passwordHash: "argon2id-test-hash",
      accountRole: "candidate",
    },
  });
  return account.userId;
}

/** Custom mode needs all three capabilities configured AND validated. */
async function configureCustomRuntime(userId: string): Promise<void> {
  for (const capabilities of [
    { llm: { modelId: "test-model" } },
    { asr: { modelId: "test-asr" } },
    { tts: { modelId: "test-tts" } },
  ]) {
    await createProviderConfiguration(userId, {
      providerType: "custom",
      providerName: `gen-${Object.keys(capabilities)[0]}`,
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      capabilities,
    });
  }
  await db.userProviderConfiguration.updateMany({
    where: { userId },
    data: { credentialStatus: "valid" },
  });
}

d("voice interview generation (integration)", () => {
  afterAll(async () => {
    await db.$disconnect();
  });

  it("carries a worker-only capability through to captioning and interview creation", async () => {
    const userId = await makeUser();
    await configureCustomRuntime(userId);
    await setActiveRuntimeMode(userId, "custom");
    await db.interviewCategory.upsert({
      where: { categoryCode: "technical" },
      create: { categoryCode: "technical", categoryName: "Technical" },
      update: { isActive: true },
    });

    dispatchMock.mockClear();
    const started = await startGeneration(userId);
    expect(started.id).toBeTruthy();
    expect(started.token).toBe("jwt");
    const meta = dispatchMock.mock.calls[0]?.[0] as { generationId: string; workerToken: string };
    expect(meta.generationId).toBe(started.id);
    const workerToken = meta.workerToken;
    expect(workerToken).toBeTruthy();

    expect((await getGeneration(userId, started.id)).status).toBe("collecting");

    await expect(postCaption(started.id, "wrong-token", { speaker: "agent", text: "hello" }))
      .rejects.toBeInstanceOf(GenerationError);
    await postCaption(started.id, workerToken, { speaker: "agent", text: "What role?" });
    expect((await getGeneration(userId, started.id)).caption?.text).toBe("What role?");

    const config = {
      role: "Frontend Engineer",
      type: "technical",
      level: "Mid level",
      techstack: "React, TypeScript",
      amount: "5",
      strictness: "Balanced",
    };
    // Simulate the generation save failing once, after the session was created.
    // The claim is released so a retry can replay that same session.
    const saveSpy = vi.spyOn(db.interviewGeneration, "update")
      .mockRejectedValueOnce(new Error("simulated generation save failure"));
    await expect(completeGeneration(started.id, workerToken, config)).rejects.toThrow(
      "simulated generation save failure",
    );
    saveSpy.mockRestore();

    // The generation id must reach session creation as the idempotency key.
    const created = await db.interviewSession.findFirst({
      where: { creationIdempotencyKey: started.id },
    });
    expect(created).not.toBeNull();

    const first = await completeGeneration(started.id, workerToken, config);
    expect(first.invitationPath).toMatch(/^\/interview\//);
    // The retry returns the original session, not a newly created one.
    const resolved = await resolveInvitation(first.invitationPath.split("/").pop()!);
    expect(resolved?.sessionId).toBe(created!.sessionId);
    const sessions = await db.interviewSession.findMany({
      where: { creationIdempotencyKey: started.id },
    });
    expect(sessions).toHaveLength(1);
    expect((await getGeneration(userId, started.id)).status).toBe("completed");

    const second = await completeGeneration(started.id, workerToken, config);
    expect(second.invitationPath).toBe(first.invitationPath);

    const done = await getGeneration(userId, started.id);
    expect(done.status).toBe("completed");
    expect(done.invitationPath).toBe(first.invitationPath);
    expect(done.config?.jobRole).toBe("Frontend Engineer");
    expect(done.config?.strictness).toBe("balanced");

    const confirmed = await confirmGeneration(userId, started.id, {
      ...done.config!,
      experienceLevel: "Senior",
      strictness: "rigorous",
      techStack: ["React"],
    });
    expect(confirmed.invitationPath).toBe(first.invitationPath);
    const afterConfirm = await getGeneration(userId, started.id);
    expect(afterConfirm.status).toBe("confirmed");
    expect(afterConfirm.config?.strictness).toBe("rigorous");
    // The confirmed setup persists its fixed primary-question set in order.
    const planned = await db.interviewPlannedQuestion.findMany({
      where: { sessionId: confirmed.sessionId },
      orderBy: { questionNumber: "asc" },
      select: { questionNumber: true, questionText: true },
    });
    expect(planned).toEqual([
      { questionNumber: 1, questionText: "Planned one?" },
      { questionNumber: 2, questionText: "Planned two?" },
      { questionNumber: 3, questionText: "Planned three?" },
      { questionNumber: 4, questionText: "Planned four?" },
      { questionNumber: 5, questionText: "Planned five?" },
    ]);

    await db.userAccount.delete({ where: { userId } });
  });

  it("replays a same-config confirmation when another request wins the claim", async () => {
    const userId = await makeUser();
    await configureCustomRuntime(userId);
    await setActiveRuntimeMode(userId, "custom");
    await db.interviewCategory.upsert({
      where: { categoryCode: "technical" },
      create: { categoryCode: "technical", categoryName: "Technical" },
      update: { isActive: true },
    });

    dispatchMock.mockClear();
    const started = await startGeneration(userId);
    const meta = dispatchMock.mock.calls[0]?.[0] as { workerToken: string };
    await completeGeneration(started.id, meta.workerToken, {
      role: "Backend Engineer",
      type: "technical",
      level: "Senior",
      techstack: "Node.js",
      amount: "5",
      strictness: "Balanced",
    });
    const done = await getGeneration(userId, started.id);
    const input = { ...done.config!, techStack: ["Node.js"] };
    const first = await confirmGeneration(userId, started.id, input);

    // Simulate a concurrent caller that read the pre-confirmation row before
    // the winner committed: only the outer owner-scoped read is stale, so the
    // conditional claim loses and the in-transaction re-read must replay.
    const stale = await db.interviewGeneration.findUniqueOrThrow({ where: { id: started.id } });
    const findFirst = vi.spyOn(db.interviewGeneration, "findFirst")
      .mockResolvedValueOnce({ ...stale, status: "completed" });
    try {
      const replayed = await confirmGeneration(userId, started.id, input);
      expect(replayed.invitationPath).toBe(first.invitationPath);
      expect(replayed.sessionId).toBe(first.sessionId);
    } finally {
      findFirst.mockRestore();
    }

    await db.userAccount.delete({ where: { userId } });
  });

  it("replays a concurrent confirmation whose plan generation failed here", async () => {
    const userId = await makeUser();
    await configureCustomRuntime(userId);
    await setActiveRuntimeMode(userId, "custom");
    await db.interviewCategory.upsert({
      where: { categoryCode: "technical" },
      create: { categoryCode: "technical", categoryName: "Technical" },
      update: { isActive: true },
    });

    dispatchMock.mockClear();
    const started = await startGeneration(userId);
    const meta = dispatchMock.mock.calls[0]?.[0] as { workerToken: string };
    await completeGeneration(started.id, meta.workerToken, {
      role: "Backend Engineer",
      type: "technical",
      level: "Senior",
      techstack: "Node.js",
      amount: "5",
      strictness: "Balanced",
    });
    const done = await getGeneration(userId, started.id);
    const input = { ...done.config!, techStack: ["Node.js"] };
    const first = await confirmGeneration(userId, started.id, input);

    // This request read the row before the winner confirmed, then its own
    // question generation failed. The re-read must replay the confirmation
    // instead of reporting a provider error.
    const confirmedRow = await db.interviewGeneration.findUniqueOrThrow({
      where: { id: started.id },
    });
    const findFirst = vi.spyOn(db.interviewGeneration, "findFirst")
      .mockResolvedValueOnce({ ...confirmedRow, status: "completed" });
    planMock.mockRejectedValueOnce(new Error("simulated provider failure"));
    try {
      const replayed = await confirmGeneration(userId, started.id, input);
      expect(replayed.invitationPath).toBe(first.invitationPath);
      expect(replayed.sessionId).toBe(first.sessionId);
    } finally {
      findFirst.mockRestore();
    }

    await db.userAccount.delete({ where: { userId } });
  });

  it("refuses to replay a confirmation whose invitation link was revoked", async () => {
    const userId = await makeUser();
    await configureCustomRuntime(userId);
    await setActiveRuntimeMode(userId, "custom");
    await db.interviewCategory.upsert({
      where: { categoryCode: "technical" },
      create: { categoryCode: "technical", categoryName: "Technical" },
      update: { isActive: true },
    });

    dispatchMock.mockClear();
    const started = await startGeneration(userId);
    const meta = dispatchMock.mock.calls[0]?.[0] as { workerToken: string };
    await completeGeneration(started.id, meta.workerToken, {
      role: "Backend Engineer",
      type: "technical",
      level: "Senior",
      techstack: "Node.js",
      amount: "5",
      strictness: "Balanced",
    });
    const done = await getGeneration(userId, started.id);
    const input = { ...done.config!, techStack: ["Node.js"] };
    const first = await confirmGeneration(userId, started.id, input);
    await revokeInvitation(userId, first.sessionId);

    // Revocation nulls the stored path; the replay must not hand that null back
    // to callers typed as string. The dashboard's Resume control mints a new one.
    await expect(confirmGeneration(userId, started.id, input)).rejects.toMatchObject({
      code: "invalid_state",
      message: expect.stringContaining("revoked"),
    });

    await db.userAccount.delete({ where: { userId } });
  });
});
