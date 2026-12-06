import { db } from "@/lib/db";
import { getObjectStore } from "@/lib/storage";

export const ACCOUNT_DELETION_GRACE_DAYS = 7;
const GRACE_MS = ACCOUNT_DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000;

export interface AccountDeletionState {
  status: string;
  requestedAt: string | null;
  deadlineAt: string | null;
}

/**
 * Typed deletion failures so the route can answer with a stable status code
 * instead of a generic 500 (the grace period ending is a conflict, not a bug).
 */
export class AccountDeletionError extends Error {
  constructor(
    readonly code: "not_found" | "deletion_expired",
    message: string,
  ) {
    super(message);
    this.name = "AccountDeletionError";
  }
}

function toDeletionState(account: {
  accountStatus: string;
  deletionRequestedAt: Date | null;
  deletionDeadlineAt: Date | null;
}): AccountDeletionState {
  return {
    status: account.accountStatus,
    requestedAt: account.deletionRequestedAt?.toISOString() ?? null,
    deadlineAt: account.deletionDeadlineAt?.toISOString() ?? null,
  };
}

export async function getAccountDeletionState(
  userId: string,
): Promise<AccountDeletionState | null> {
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      accountStatus: true,
      deletionRequestedAt: true,
      deletionDeadlineAt: true,
    },
  });
  return account ? toDeletionState(account) : null;
}

export async function requestAccountDeletion(
  userId: string,
): Promise<AccountDeletionState> {
  const now = new Date();
  const deadline = new Date(now.getTime() + GRACE_MS);
  const result = await db.userAccount.updateMany({
    where: { userId, accountStatus: "active" },
    data: {
      accountStatus: "pending_deletion",
      deletionRequestedAt: now,
      deletionDeadlineAt: deadline,
      deactivatedAt: null,
    },
  });
  if (result.count === 0) {
    const state = await getAccountDeletionState(userId);
    if (!state) throw new Error("Account not found.");
    return state;
  }
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      accountStatus: true,
      deletionRequestedAt: true,
      deletionDeadlineAt: true,
    },
  });
  if (!account) throw new Error("Account not found.");
  return toDeletionState(account);
}

export async function cancelAccountDeletion(
  userId: string,
): Promise<AccountDeletionState> {
  const result = await db.userAccount.updateMany({
    // Only a request whose grace period is still open and whose purge has not
    // claimed the row can be cancelled. After the deadline the pending request
    // is final; once `purgeStartedAt` is set the purge may already have removed
    // stored objects, so reactivating the row would leave it pointing at
    // deleted bytes. The deadline is compared with a timestamp taken as late as
    // possible (at dispatch) so a handler delayed across the deadline cannot
    // restore the account using an earlier clock reading.
    where: {
      userId,
      accountStatus: "pending_deletion",
      purgeStartedAt: null,
      deletionDeadlineAt: { gt: new Date() },
    },
    data: {
      accountStatus: "active",
      deletionRequestedAt: null,
      deletionDeadlineAt: null,
      deactivatedAt: null,
    },
  });
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      accountStatus: true,
      deletionRequestedAt: true,
      deletionDeadlineAt: true,
      purgeStartedAt: true,
    },
  });
  if (!account) {
    throw new AccountDeletionError("not_found", "Account not found.");
  }
  const state = toDeletionState(account);
  if (result.count === 0 && state.status === "pending_deletion") {
    // The zero-row update can also mean a retried POST recreated the request
    // after the conditional write ran, so the pending row we read may not be
    // the one whose grace period elapsed. Only refuse when it is already being
    // purged or its deadline has genuinely passed (or is missing); a pending
    // request with a future deadline and no claim is still cancellable and its
    // state is returned as-is.
    const deadline = state.deadlineAt ? Date.parse(state.deadlineAt) : Number.NaN;
    if (
      account.purgeStartedAt ||
      !Number.isFinite(deadline) ||
      deadline <= Date.now()
    ) {
      throw new AccountDeletionError(
        "deletion_expired",
        "The deletion grace period has ended; this account can no longer be restored.",
      );
    }
  }
  return state;
}

/**
 * Permanently purges one account whose grace period has ended.
 *
 * Order: cheap pre-check, non-cancellable claim, storage deletes, conditional
 * row delete. Stored objects are deleted *outside* the database transaction,
 * one by one, before the row is removed. A large account can own hundreds of
 * objects and a store can be slower than a transaction timeout; doing that work
 * inside the transaction meant a late object rolled everything back and every
 * retry repeated all deletes. Outside it, a crash before the row delete leaves
 * the account pending and past its deadline, and the next attempt simply
 * re-issues deletes for objects that are already gone (`deleteObject` treats a
 * missing key as success), so progress is never lost. Storage errors are
 * deliberately not swallowed here: the sweep retries them and the interactive
 * callers turn them into their normal pending-deletion result.
 *
 * The claim (`purgeStartedAt`) is what makes cancellation safe: it is written
 * before any object is removed and `cancelAccountDeletion` refuses a claimed
 * row. A cancel whose handler started before the deadline but reaches the
 * database afterwards therefore cannot flip the row back to `active` while its
 * bytes are being deleted. The claim is a cancellation fence, not a worker
 * lease: re-claiming an already claimed row is allowed (and refreshes the
 * timestamp) so an interrupted purge, including one whose row delete failed,
 * can be retried immediately. Overlapping sweeps stay safe because the deletes
 * are idempotent and the row delete is conditional; the row lock in the final
 * transaction still serialises them.
 */
export async function purgeExpiredAccount(userId: string): Promise<boolean> {
  const inspected = await db.userAccount.findUnique({
    where: { userId },
    select: { accountStatus: true, deletionDeadlineAt: true },
  });
  if (!inspected) return false;
  if (inspected.accountStatus !== "pending_deletion") return false;
  const deadlineAt = inspected.deletionDeadlineAt;
  if (!deadlineAt || deadlineAt.getTime() > Date.now()) return false;

  // Claim before touching storage. The exact deadline pins the claim to the
  // request that was inspected: a request recreated after a cancellation has a
  // different deadline and must never have its objects removed by this sweep.
  const claimed = await db.$transaction(
    async (tx) => {
      const claim = await tx.userAccount.updateMany({
        where: {
          userId,
          accountStatus: "pending_deletion",
          deletionDeadlineAt: deadlineAt,
          purgeStartedAt: null,
        },
        data: { purgeStartedAt: new Date() },
      });
      if (claim.count > 0) return true;
      // Resume an interrupted purge: the row is already fenced against
      // cancellation, so re-assert the claim instead of waiting for a stale
      // window. The timestamp is refreshed to record this attempt.
      const resumed = await tx.userAccount.updateMany({
        where: {
          userId,
          accountStatus: "pending_deletion",
          deletionDeadlineAt: deadlineAt,
          purgeStartedAt: { not: null },
        },
        data: { purgeStartedAt: new Date() },
      });
      return resumed.count > 0;
    },
    { timeout: 15_000 },
  );
  if (!claimed) return false;

  // The row is fenced now, so the keys cannot become reachable again while the
  // sweep runs; read them after the claim, never before it.
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      candidateProfile: {
        select: { resumes: { select: { storageKey: true } } },
      },
      sessions: {
        select: { recordings: { select: { storageKey: true } } },
      },
    },
  });
  if (!account) return false;

  const storageKeys = [
    ...(account.candidateProfile?.resumes.map((resume) => resume.storageKey) ?? []),
    ...account.sessions.flatMap((session) =>
      session.recordings.map((recording) => recording.storageKey),
    ),
  ];
  const objectStore = getObjectStore();
  for (const storageKey of storageKeys) {
    // Not caught: the caller decides whether a failed delete is retried (the
    // sweep) or becomes a normal pending-deletion sign-in result.
    await objectStore.deleteObject(storageKey);
  }

  return db.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<Array<{ user_id: string }>>`
        SELECT user_id FROM user_account WHERE user_id = ${userId}::uuid FOR UPDATE
      `;
      if (locked.length === 0) return false;

      const current = await tx.userAccount.findUnique({
        where: { userId },
        select: {
          accountStatus: true,
          deletionDeadlineAt: true,
          purgeStartedAt: true,
        },
      });
      if (!current) return false;
      if (current.accountStatus !== "pending_deletion") return false;
      if (!current.purgeStartedAt) return false;
      if (
        !current.deletionDeadlineAt ||
        current.deletionDeadlineAt.getTime() > Date.now() ||
        // A request recreated after a cancellation carries a new deadline;
        // never remove objects that were selected for an older request.
        current.deletionDeadlineAt.getTime() !== deadlineAt.getTime()
      ) {
        return false;
      }

      const deleted = await tx.userAccount.deleteMany({
        where: {
          userId,
          accountStatus: "pending_deletion",
          deletionDeadlineAt: deadlineAt,
        },
      });
      return deleted.count > 0;
    },
    { timeout: 15_000 },
  );
}

export interface PurgeSweepResult {
  /** Pending-deletion accounts whose deadline had passed when claimed. */
  scanned: number;
  purged: number;
  failed: number;
}

/**
 * Scheduled sweep for FR-AUTH-009 (ADR-0004: job state lives on the domain
 * row). The account row *is* the queued job, so no separate queue table is
 * required: purgeExpiredAccount re-validates status and deadline before each
 * delete, which makes overlapping or retried sweeps safe.
 */
export async function purgeExpiredAccounts(limit = 50): Promise<PurgeSweepResult> {
  const bounded = Math.min(Math.max(limit, 1), 200);
  const candidates = await db.userAccount.findMany({
    where: {
      accountStatus: "pending_deletion",
      deletionDeadlineAt: { lte: new Date() },
    },
    orderBy: { deletionDeadlineAt: "asc" },
    take: bounded,
    select: { userId: true },
  });

  let purged = 0;
  let failed = 0;
  for (const { userId } of candidates) {
    try {
      if (await purgeExpiredAccount(userId)) purged += 1;
    } catch {
      // One broken account must not stop the sweep; the next run retries it
      // because the row is still pending and still past its deadline.
      failed += 1;
      console.error("account purge sweep: one account failed to purge");
    }
  }

  return { scanned: candidates.length, purged, failed };
}

export async function exportAccountData(userId: string): Promise<unknown> {
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      userId: true,
      email: true,
      accountRole: true,
      accountStatus: true,
      createdAt: true,
      updatedAt: true,
      audioProcessingConsentAt: true,
      audioProcessingNoticeVersion: true,
      candidateProfile: true,
    },
  });
  if (!account) throw new Error("Account not found.");

  const [resumes, sessions] = await Promise.all([
    db.candidateResume.findMany({
      where: { profileUserId: userId },
      orderBy: { createdAt: "desc" },
    }),
    db.interviewSession.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      include: {
        messages: { orderBy: { sequenceNumber: "asc" } },
        evaluation: true,
      },
    }),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    account,
    resumes: resumes.map((resume) => ({
      resumeId: resume.resumeId,
      originalFileName: resume.originalFileName,
      mimeType: resume.mimeType,
      fileSizeBytes: Number(resume.fileSizeBytes),
      isSharedWithRecruiters: resume.isSharedWithRecruiters,
      sharingConsentedAt: resume.sharingConsentedAt,
      sharingConsentVersion: resume.sharingConsentVersion,
      sharingRevokedAt: resume.sharingRevokedAt,
      createdAt: resume.createdAt,
    })),
    sessions,
  };
}
