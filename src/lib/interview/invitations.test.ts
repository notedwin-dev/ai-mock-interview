import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    interviewSession: { updateMany: vi.fn() },
    interviewGeneration: { updateMany: vi.fn() },
  };
  return {
    tx,
    db: {
      interviewSession: { findFirst: vi.fn() },
      interviewGeneration: { findFirst: vi.fn() },
      $transaction: vi.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx)),
    },
  };
});
vi.mock("@/lib/db", () => ({ db: mocks.db }));

import { createInvitationToken, hashInvitationToken, invitationPath } from "./invitation-token";
import { issueInvitation } from "./invitations";

const userId = "owner";
const sessionId = "33333333-3333-4333-8333-333333333333";
const token = createInvitationToken();
const path = invitationPath(token);
const active = {
  sessionId,
  status: "active",
  invitationTokenHash: hashInvitationToken(token),
  invitationRevokedAt: null,
};

describe("invitation reissue", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.db.interviewSession.findFirst.mockResolvedValue(active);
    mocks.db.interviewGeneration.findFirst.mockResolvedValue({ invitationPath: path });
    mocks.tx.interviewSession.updateMany.mockResolvedValue({ count: 1 });
  });

  it("reuses the verified active link without rotating the agent token", async () => {
    await expect(issueInvitation(userId, sessionId, { allowActive: true })).resolves.toEqual({
      path, token, status: "active",
    });
    expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "a different token", storedPath: invitationPath(createInvitationToken()), revokedAt: null },
    { reason: "a revoked token", storedPath: path, revokedAt: new Date("2026-11-30") },
    { reason: "no stored path", storedPath: null, revokedAt: null },
  ])("rotates an active link with $reason and updates the history path", async ({ storedPath, revokedAt }) => {
    mocks.db.interviewSession.findFirst.mockResolvedValue({ ...active, invitationRevokedAt: revokedAt });
    mocks.db.interviewGeneration.findFirst.mockResolvedValue({ invitationPath: storedPath });

    const issued = await issueInvitation(userId, sessionId, { allowActive: true });

    expect(issued.status).toBe("active");
    expect(issued.token).not.toBe(token);
    expect(issued.path).toBe(invitationPath(issued.token));
    expect(issued.path).not.toBe(storedPath);
    expect(mocks.tx.interviewSession.updateMany).toHaveBeenCalledWith({
      where: { sessionId, status: { not: "completed" } },
      data: { invitationTokenHash: hashInvitationToken(issued.token), invitationRevokedAt: null },
    });
    expect(mocks.tx.interviewGeneration.updateMany).toHaveBeenCalledWith({
      where: { sessionId },
      data: { invitationPath: issued.path },
    });
  });

  it("does not publish a new history path if reissue loses a lifecycle race", async () => {
    mocks.db.interviewSession.findFirst.mockResolvedValue({ ...active, status: "scheduled" });
    mocks.tx.interviewSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(issueInvitation(userId, sessionId)).rejects.toMatchObject({ code: "invalid_state" });
    expect(mocks.tx.interviewSession.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { sessionId, status: { notIn: ["active", "completed"] } },
    }));
    expect(mocks.tx.interviewGeneration.updateMany).not.toHaveBeenCalled();
  });
});
