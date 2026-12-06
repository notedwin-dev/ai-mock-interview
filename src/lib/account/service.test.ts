import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  updateMany: vi.fn(),
  findUnique: vi.fn(),
  deleteAccount: vi.fn(),
  deleteMany: vi.fn(),
  findResumes: vi.fn(),
  findSessions: vi.fn(),
  deleteObject: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const transactionClient = {
    $queryRaw: mocks.queryRaw,
    userAccount: {
      updateMany: mocks.updateMany,
      findUnique: mocks.findUnique,
      deleteMany: mocks.deleteMany,
    },
  };
  // The claim and the row delete each run in one short interactive
  // transaction; tests run both callbacks against the same mocked client.
  mocks.transaction.mockImplementation(
    (run: (client: typeof transactionClient) => unknown) => run(transactionClient),
  );
  return {
    db: {
      $transaction: mocks.transaction,
      userAccount: {
        updateMany: mocks.updateMany,
        findUnique: mocks.findUnique,
        delete: mocks.deleteAccount,
        deleteMany: mocks.deleteMany,
      },
      candidateResume: { findMany: mocks.findResumes },
      interviewSession: { findMany: mocks.findSessions },
    },
  };
});

vi.mock("@/lib/storage", () => ({
  getObjectStore: () => ({ deleteObject: mocks.deleteObject }),
}));

import {
  cancelAccountDeletion,
  exportAccountData,
  purgeExpiredAccount,
  requestAccountDeletion,
} from "./service";

const USER_ID = "11111111-1111-4111-8111-111111111111";

describe("account deletion service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([{ user_id: USER_ID }]);
  });

  it("schedules deletion with a seven-day deadline", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionRequestedAt: new Date("2026-01-01T00:00:00Z"),
      deletionDeadlineAt: new Date("2026-01-08T00:00:00Z"),
    });

    const state = await requestAccountDeletion(USER_ID);

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, accountStatus: "active" },
      data: expect.objectContaining({
        accountStatus: "pending_deletion",
        deletionRequestedAt: expect.any(Date),
        deletionDeadlineAt: expect.any(Date),
      }),
    });
    const data = mocks.updateMany.mock.calls[0]![0].data;
    expect(
      data.deletionDeadlineAt.getTime() - data.deletionRequestedAt.getTime(),
    ).toBe(7 * 24 * 60 * 60 * 1000);
    expect(state.status).toBe("pending_deletion");
  });

  it("cancels a pending deletion without touching an active account", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.findUnique.mockResolvedValue({
      accountStatus: "active",
      deletionRequestedAt: null,
      deletionDeadlineAt: null,
    });

    const state = await cancelAccountDeletion(USER_ID);

    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        accountStatus: "pending_deletion",
        purgeStartedAt: null,
        deletionDeadlineAt: { gt: expect.any(Date) },
      },
      data: {
        accountStatus: "active",
        deletionRequestedAt: null,
        deletionDeadlineAt: null,
        deactivatedAt: null,
      },
    });
    expect(state.status).toBe("active");
  });

  it("refuses to cancel after the grace period has ended", async () => {
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionRequestedAt: new Date("2026-01-01T00:00:00Z"),
      deletionDeadlineAt: new Date("2026-01-08T00:00:00Z"),
    });

    await expect(cancelAccountDeletion(USER_ID)).rejects.toMatchObject({
      code: "deletion_expired",
    });
    // The state read is only for the decision; nothing was restored.
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.findUnique).toHaveBeenCalledTimes(1);
  });

  it("returns a pending request recreated after the cancel write instead of reporting expiration", async () => {
    // A retried POST can create a new request between the conditional update
    // and the state read; its future deadline means cancellation is not expired.
    mocks.updateMany.mockResolvedValue({ count: 0 });
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionRequestedAt: new Date(),
      deletionDeadlineAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });

    await expect(cancelAccountDeletion(USER_ID)).resolves.toMatchObject({
      status: "pending_deletion",
    });
  });

  it("refuses a cancellation delayed past the deadline that the purge has claimed", async () => {
    // The request starts before the deadline but reaches the database after it,
    // by which time the purge has claimed the row and may already be deleting
    // stored objects. Reactivating the row here would leave it pointing at
    // deleted bytes, so the conditional write must match nothing and the
    // refusal must not rely on the clock read taken when the handler started.
    const startedAt = new Date("2026-01-08T00:00:00Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(startedAt);
      mocks.updateMany.mockImplementation(async () => {
        vi.setSystemTime(new Date(startedAt.getTime() + 120_000));
        return { count: 0 };
      });
      mocks.findUnique.mockResolvedValue({
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(startedAt.getTime() - 7 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(startedAt.getTime() + 60_000),
        purgeStartedAt: new Date(startedAt.getTime() + 90_000),
      });

      await expect(cancelAccountDeletion(USER_ID)).rejects.toMatchObject({
        code: "deletion_expired",
      });
      expect(mocks.updateMany).toHaveBeenCalledTimes(1);
      expect(mocks.updateMany.mock.calls[0]![0].where.purgeStartedAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a cancellation whose deadline elapses while the request is in flight", async () => {
    // Same delay without a purge claim: the decision must compare the deadline
    // with the clock at decision time, not one captured before the write.
    const startedAt = new Date("2026-01-08T00:00:00Z");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(startedAt);
      mocks.updateMany.mockImplementation(async () => {
        vi.setSystemTime(new Date(startedAt.getTime() + 120_000));
        return { count: 0 };
      });
      mocks.findUnique.mockResolvedValue({
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(startedAt.getTime() - 7 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(startedAt.getTime() + 60_000),
        purgeStartedAt: null,
      });

      await expect(cancelAccountDeletion(USER_ID)).rejects.toMatchObject({
        code: "deletion_expired",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims before deleting stored objects and deletes the row under the lock", async () => {
    const deadline = new Date(Date.now() - 1_000);
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionDeadlineAt: deadline,
      purgeStartedAt: new Date(),
      candidateProfile: { resumes: [{ storageKey: "resumes/a.pdf" }] },
      sessions: [],
    });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockResolvedValue(undefined);

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(true);

    // Pre-check, key read after the claim, and the locked re-read.
    expect(mocks.findUnique).toHaveBeenCalledTimes(3);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        accountStatus: "pending_deletion",
        deletionDeadlineAt: deadline,
        purgeStartedAt: null,
      },
      data: { purgeStartedAt: expect.any(Date) },
    });
    expect(mocks.deleteObject).toHaveBeenCalledWith("resumes/a.pdf");
    // The claim fences cancellation and must land before any bytes are removed;
    // the storage work then finishes before the row lock is taken, so a slow
    // store can never hold that lock or exhaust the transaction timeout.
    expect(mocks.updateMany.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.deleteObject.mock.invocationCallOrder[0]!,
    );
    expect(mocks.deleteObject.mock.invocationCallOrder[0]!).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0]!,
    );
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        accountStatus: "pending_deletion",
        deletionDeadlineAt: deadline,
      },
    });
  });

  it("resumes an already claimed purge so an interrupted retry can finish", async () => {
    const deadline = new Date(Date.now() - 1_000);
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionDeadlineAt: deadline,
      purgeStartedAt: new Date(),
      candidateProfile: null,
      sessions: [],
    });
    // The fresh claim matches nothing because an earlier attempt already
    // claimed the row; the resume update re-asserts the fence.
    mocks.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });
    mocks.deleteMany.mockResolvedValue({ count: 1 });

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(true);
    expect(mocks.updateMany).toHaveBeenCalledTimes(2);
    expect(mocks.updateMany.mock.calls[1]![0].where).toMatchObject({
      purgeStartedAt: { not: null },
    });
    expect(mocks.deleteMany).toHaveBeenCalled();
  });

  it("stops when the claim fails because the inspected request is gone", async () => {
    // A request recreated after a cancellation carries a new deadline, so both
    // claim writes match nothing and this sweep must not touch storage.
    const deadline = new Date(Date.now() - 1_000);
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionDeadlineAt: deadline,
      candidateProfile: { resumes: [{ storageKey: "resumes/a.pdf" }] },
      sessions: [],
    });
    mocks.updateMany.mockResolvedValue({ count: 0 });

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("surfaces a storage failure after the claim without deleting the row", async () => {
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionDeadlineAt: new Date(Date.now() - 1_000),
      candidateProfile: { resumes: [{ storageKey: "resumes/a.pdf" }] },
      sessions: [],
    });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockRejectedValue(new Error("storage unavailable"));

    // Not caught inside the purge: the caller decides how to retry, and the
    // claim stays set so the retry can resume immediately.
    await expect(purgeExpiredAccount(USER_ID)).rejects.toThrow("storage unavailable");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("stops when the row disappeared after the claim", async () => {
    mocks.findUnique
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: new Date(Date.now() - 1_000),
      })
      .mockResolvedValueOnce(null);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockResolvedValue(undefined);

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps an expired request that is not pending", async () => {
    mocks.findUnique.mockResolvedValue({
      accountStatus: "active",
      deletionDeadlineAt: new Date(Date.now() - 1_000),
      candidateProfile: null,
      sessions: [],
    });

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps an account whose grace period has not ended", async () => {
    mocks.findUnique.mockResolvedValue({
      accountStatus: "pending_deletion",
      deletionDeadlineAt: new Date(Date.now() + 60_000),
      candidateProfile: { resumes: [{ storageKey: "resumes/a.pdf" }] },
      sessions: [],
    });

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses the row delete when the locked row is no longer pending", async () => {
    const deadline = new Date(Date.now() - 1_000);
    mocks.findUnique
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: deadline,
      })
      .mockResolvedValueOnce({ candidateProfile: null, sessions: [] })
      .mockResolvedValueOnce({
        accountStatus: "active",
        deletionDeadlineAt: null,
        purgeStartedAt: new Date(),
      });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockResolvedValue(undefined);

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.queryRaw).toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses the row delete when the claim was cleared before the lock", async () => {
    const deadline = new Date(Date.now() - 1_000);
    mocks.findUnique
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: deadline,
      })
      .mockResolvedValueOnce({ candidateProfile: null, sessions: [] })
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: deadline,
        purgeStartedAt: null,
      });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockResolvedValue(undefined);

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses the row delete when the locked deadline is not the one inspected", async () => {
    const inspected = new Date(Date.now() - 1_000);
    mocks.findUnique
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: inspected,
      })
      .mockResolvedValueOnce({ candidateProfile: null, sessions: [] })
      .mockResolvedValueOnce({
        accountStatus: "pending_deletion",
        deletionDeadlineAt: new Date(inspected.getTime() + 7 * 24 * 60 * 60 * 1000),
        purgeStartedAt: new Date(),
      });
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.deleteObject.mockResolvedValue(undefined);

    await expect(purgeExpiredAccount(USER_ID)).resolves.toBe(false);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("exports account, resume metadata and sessions", async () => {
    mocks.findUnique.mockResolvedValue({
      userId: USER_ID,
      email: "candidate@example.com",
      accountRole: "candidate",
      accountStatus: "active",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      audioProcessingConsentAt: new Date("2026-01-01T00:00:00Z"),
      audioProcessingNoticeVersion: "2026-11",
      candidateProfile: { displayName: "Jane" },
    });
    mocks.findResumes.mockResolvedValue([
      {
        resumeId: "22222222-2222-4222-8222-222222222222",
        originalFileName: "jane.pdf",
        mimeType: "application/pdf",
        fileSizeBytes: 1234n,
        isSharedWithRecruiters: false,
        sharingConsentedAt: null,
        sharingConsentVersion: null,
        sharingRevokedAt: null,
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    ]);
    mocks.findSessions.mockResolvedValue([{ sessionId: "session-1" }]);

    const exported = (await exportAccountData(USER_ID)) as {
      account: { email: string };
      resumes: Array<{ fileSizeBytes: number }>;
      sessions: unknown[];
    };

    expect(exported.account.email).toBe("candidate@example.com");
    expect(exported.resumes[0]!.fileSizeBytes).toBe(1234);
    expect(exported.sessions).toHaveLength(1);
  });
});
