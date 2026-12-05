import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    interviewGeneration: { updateMany: vi.fn() },
    interviewCategory: { findFirst: vi.fn() },
    interviewSession: { update: vi.fn() },
  };
  return {
    tx,
    db: {
      interviewGeneration: { ...tx.interviewGeneration, findFirst: vi.fn(), findUniqueOrThrow: vi.fn() },
      interviewCategory: tx.interviewCategory,
      interviewSession: { findUnique: vi.fn() },
      $transaction: vi.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)),
    },
    plan: vi.fn(),
    replacePlan: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("./question-plan", () => ({
  generateQuestionPlanForUser: mocks.plan,
  replaceQuestionPlan: mocks.replacePlan,
}));

import { completeComposedGeneration, confirmGeneration } from "./generation";

const userId = "owner";
const id = "generation";
const sessionId = "session";
const oldPath = "/interview/original";
const config = {
  purpose: "Practise API design",
  jobRole: "Backend engineer",
  jobDescription: "",
  strictness: "balanced",
  category: "technical",
  techStack: [],
};
const completed = { id, sessionId, status: "completed", invitationPath: oldPath };
const revoked = { code: "invalid_state", message: expect.stringMatching(/revoked.*resume/i) };

beforeEach(() => vi.resetAllMocks());

describe("generation invitation replay", () => {
  it.each(["completed", "confirmed"])("rejects completion replay when a %s link was revoked", async (status) => {
    mocks.db.interviewGeneration.findFirst.mockResolvedValue({ ...completed, status, invitationPath: null });

    await expect(completeComposedGeneration(userId, id, {})).rejects.toMatchObject(revoked);
    expect(mocks.tx.interviewGeneration.updateMany).not.toHaveBeenCalled();
  });

  it("does not return a revoked link when another request won the completion claim", async () => {
    mocks.db.interviewGeneration.findFirst.mockResolvedValue({ id, status: "collecting" });
    mocks.tx.interviewGeneration.updateMany.mockResolvedValue({ count: 0 });
    mocks.db.interviewGeneration.findUniqueOrThrow.mockResolvedValue({ ...completed, invitationPath: null });

    await expect(completeComposedGeneration(userId, id, {})).rejects.toMatchObject(revoked);
  });

  it("rejects a same-config confirmation replay after revocation without regenerating questions", async () => {
    mocks.db.interviewGeneration.findFirst.mockResolvedValue({
      ...completed, status: "confirmed", configJson: config, invitationPath: null,
    });

    await expect(confirmGeneration(userId, id, config)).rejects.toMatchObject(revoked);
    expect(mocks.plan).not.toHaveBeenCalled();
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    { runtimeMode: "custom", routeMode: "custom", latestPath: null },
    { runtimeMode: "preset_realtime", routeMode: "realtime", latestPath: null },
    { runtimeMode: "custom", routeMode: "custom", latestPath: "/interview/reissued" },
  ])("uses $routeMode planning and reads the current link after confirming ($latestPath)", async ({
    runtimeMode, routeMode, latestPath,
  }) => {
    mocks.db.interviewGeneration.findFirst.mockResolvedValue(completed);
    mocks.db.interviewGeneration.findUniqueOrThrow.mockResolvedValue({ invitationPath: latestPath });
    mocks.tx.interviewGeneration.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.interviewCategory.findFirst.mockResolvedValue({ categoryId: "tech", categoryName: "Technical" });
    mocks.db.interviewSession.findUnique.mockResolvedValue({ runtimeMode });
    const questions = ["How would you design a paginated API?"];
    mocks.plan.mockResolvedValue(questions);

    const confirmation = confirmGeneration(userId, id, config);
    if (latestPath === null) {
      await expect(confirmation).rejects.toMatchObject(revoked);
    } else {
      await expect(confirmation).resolves.toEqual({ invitationPath: latestPath, sessionId });
    }
    expect(mocks.plan).toHaveBeenCalledWith(userId, expect.objectContaining({ jobRole: config.jobRole }), routeMode);
    expect(mocks.replacePlan).toHaveBeenCalledWith(mocks.tx, sessionId, questions);
    expect(mocks.db.interviewGeneration.findUniqueOrThrow).toHaveBeenCalledAfter(mocks.tx.interviewSession.update);
  });
});
