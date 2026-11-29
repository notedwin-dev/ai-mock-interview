import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Hermetic tests for the composed voice planner's generation record. The
 * database, the live-provider seams and interview creation are all replaced;
 * no network, no PostgreSQL and no LiveKit dispatch is involved.
 */
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  findFirst: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  createInterview: vi.fn(),
  mint: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    interviewGeneration: {
      create: mocks.create,
      findFirst: mocks.findFirst,
      findUniqueOrThrow: mocks.findUniqueOrThrow,
      update: mocks.update,
      updateMany: mocks.updateMany,
    },
  },
}));
vi.mock("@/lib/livekit/env", () => ({ getLiveKitConfig: vi.fn() }));
vi.mock("./livekit-token", () => ({ mintParticipantToken: mocks.mint }));
vi.mock("./livekit-dispatch", () => ({ dispatchGeneratorAgent: mocks.dispatch }));
vi.mock("./agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent")>();
  return { ...actual, createInterviewFromAgentConfig: mocks.createInterview };
});

import { COMPLETION_CLAIM_EXPIRY_MS, GenerationError } from "./generation";
import {
  assertComposedOwner,
  completeComposedGeneration,
  startComposedGeneration,
} from "./generation";

const USER = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const CONFIG = {
  purpose: "practice technical screens",
  jobRole: "Backend Engineer",
  jobDescription: "Design APIs",
  strictness: "balanced",
  category: "technical",
} as const;
const SESSION = { sessionId: "session-1", invitation: { path: "/interview/token" } };

function collecting(id = "g1") {
  return { id, userId: USER, status: "collecting", sessionId: null, invitationPath: null };
}

describe("composed generation helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({});
    mocks.findFirst.mockImplementation(async () => collecting());
    mocks.findUniqueOrThrow.mockResolvedValue({
      ...collecting(),
      status: "completed",
      sessionId: SESSION.sessionId,
      invitationPath: SESSION.invitation.path,
    });
    mocks.update.mockResolvedValue({});
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.createInterview.mockResolvedValue(SESSION);
  });

  it("creates an owner-scoped compose record without minting a LiveKit session", async () => {
    const started = await startComposedGeneration(USER);
    const data = mocks.create.mock.calls[0]?.[0]?.data as {
      id: string;
      userId: string;
      roomName: string;
      workerTokenHash: string;
    };
    expect(data.id).toBe(started.id);
    expect(data.userId).toBe(USER);
    expect(data.roomName).toBe(`compose-${started.id}`);
    expect(data.workerTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a generation that belongs to another candidate", async () => {
    mocks.findFirst.mockResolvedValueOnce(null);
    await expect(assertComposedOwner(OTHER, "g1")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { id: "g1", userId: OTHER } });
  });

  it("completes once with the generation id as the creation idempotency key", async () => {
    const result = await completeComposedGeneration(USER, "g1", {
      config: CONFIG,
      missingFields: [],
    });
    expect(result).toEqual({ invitationPath: SESSION.invitation.path });
    expect(mocks.createInterview).toHaveBeenCalledWith(USER, {
      config: CONFIG,
      missingFields: [],
      idempotencyKey: "g1",
    });
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: "g1" },
      data: expect.objectContaining({
        status: "completed",
        sessionId: SESSION.sessionId,
        invitationPath: SESSION.invitation.path,
        configJson: CONFIG,
      }),
    });
  });

  it("replays a completed session without creating a second interview", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      ...collecting(),
      status: "completed",
      sessionId: SESSION.sessionId,
      invitationPath: SESSION.invitation.path,
    });
    const result = await completeComposedGeneration(USER, "g1", {
      config: CONFIG,
      missingFields: [],
    });
    expect(result.invitationPath).toBe(SESSION.invitation.path);
    expect(mocks.createInterview).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("returns the winning caller's interview when another claim holds the row", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    const result = await completeComposedGeneration(USER, "g1", {
      config: CONFIG,
      missingFields: [],
    });
    expect(result.invitationPath).toBe(SESSION.invitation.path);
    expect(mocks.createInterview).not.toHaveBeenCalled();
  });

  it("releases the claim when creation fails or fields are still missing", async () => {
    mocks.createInterview.mockRejectedValueOnce(new Error("simulated failure"));
    await expect(
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
    ).rejects.toThrow("simulated failure");
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "g1", status: "completing" },
      data: { status: "collecting" },
    });

    mocks.updateMany.mockClear();
    await expect(
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: ["strictness"] }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "g1", status: "completing" },
      data: { status: "collecting" },
    });
    expect(mocks.createInterview).toHaveBeenCalledTimes(1);
  });

  it("maps a missing interview on a replay to a typed error", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      ...collecting(),
      status: "completed",
      sessionId: null,
      invitationPath: null,
    });
    await expect(
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
    ).rejects.toBeInstanceOf(GenerationError);
    expect(mocks.createInterview).not.toHaveBeenCalled();
  });

  it("takes over a stale completion claim and replays the existing session", async () => {
    // A process stopped after claiming and after the interview was created but
    // before the row was marked completed, leaving a stale `completing` row.
    mocks.findFirst.mockResolvedValueOnce({
      ...collecting(),
      status: "completing",
      sessionId: SESSION.sessionId,
      invitationPath: SESSION.invitation.path,
      updatedAt: new Date(Date.now() - COMPLETION_CLAIM_EXPIRY_MS - 5_000),
    });
    const result = await completeComposedGeneration(USER, "g1", {
      config: CONFIG,
      missingFields: [],
    });
    expect(result.invitationPath).toBe(SESSION.invitation.path);
    // The stable generation id is still the creation idempotency key, so the
    // pre-crash session is replayed rather than duplicated.
    expect(mocks.createInterview).toHaveBeenCalledWith(USER, {
      config: CONFIG,
      missingFields: [],
      idempotencyKey: "g1",
    });
    const where = mocks.updateMany.mock.calls[0]?.[0]?.where as {
      OR?: Array<{ status?: string; updatedAt?: { lt: Date } }>;
    };
    expect(where.OR).toEqual([
      { status: "collecting" },
      { status: "completing", updatedAt: { lt: expect.any(Date) } },
    ]);
    const cutoff = where.OR![1]!.updatedAt!.lt.getTime();
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(COMPLETION_CLAIM_EXPIRY_MS - 1_000);
    expect(Date.now() - cutoff).toBeLessThan(COMPLETION_CLAIM_EXPIRY_MS + 1_000);
  });

  it("refuses to steal a fresh completion claim", async () => {
    const fresh = {
      ...collecting(),
      status: "completing",
      sessionId: null,
      invitationPath: null,
      updatedAt: new Date(),
    };
    mocks.findFirst.mockResolvedValueOnce(fresh);
    // The failed conditional update re-reads the row: another caller holds a
    // fresh claim and has not created a session yet.
    mocks.findUniqueOrThrow.mockResolvedValueOnce(fresh);
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
    ).rejects.toMatchObject({ code: "invalid_state" });
    expect(mocks.createInterview).not.toHaveBeenCalled();
  });

  it("lets only one of two concurrent claims create the interview", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    // The loser re-reads the winner's already-completed row.
    mocks.findUniqueOrThrow.mockResolvedValue({
      ...collecting(),
      status: "completed",
      sessionId: SESSION.sessionId,
      invitationPath: SESSION.invitation.path,
    });
    const [first, second] = await Promise.all([
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
    ]);
    expect(first.invitationPath).toBe(SESSION.invitation.path);
    expect(second.invitationPath).toBe(SESSION.invitation.path);
    expect(mocks.createInterview).toHaveBeenCalledTimes(1);
  });

  it("releases a taken-over claim when creation fails", async () => {
    mocks.findFirst.mockResolvedValueOnce({
      ...collecting(),
      status: "completing",
      sessionId: null,
      invitationPath: null,
      updatedAt: new Date(Date.now() - COMPLETION_CLAIM_EXPIRY_MS - 5_000),
    });
    mocks.createInterview.mockRejectedValueOnce(new Error("simulated takeover failure"));
    await expect(
      completeComposedGeneration(USER, "g1", { config: CONFIG, missingFields: [] }),
    ).rejects.toThrow("simulated takeover failure");
    expect(mocks.updateMany).toHaveBeenLastCalledWith({
      where: { id: "g1", status: "completing" },
      data: { status: "collecting" },
    });
  });
});
