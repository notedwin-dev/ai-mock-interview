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
  const now = new Date();
  const result = await db.userAccount.updateMany({
    // Only a request whose grace period is still open can be cancelled; after
    // the deadline the pending request is final and the purge owns the row.
    where: {
      userId,
      accountStatus: "pending_deletion",
      deletionDeadlineAt: { gt: now },
    },
    data: {
      accountStatus: "active",
      deletionRequestedAt: null,
      deletionDeadlineAt: null,
      deactivatedAt: null,
    },
  });
  const state = await getAccountDeletionState(userId);
  if (!state) {
    throw new AccountDeletionError("not_found", "Account not found.");
  }
  if (result.count === 0 && state.status === "pending_deletion") {
    // The zero-row update can also mean a retried POST recreated the request
    // after the conditional write ran, so the pending row we read may not be
    // the one whose grace period elapsed. Only refuse when its deadline has
    // genuinely passed (or is missing); a pending request with a future
    // deadline is still cancellable and its state is returned as-is.
    const deadline = state.deadlineAt ? Date.parse(state.deadlineAt) : Number.NaN;
    if (!Number.isFinite(deadline) || deadline <= now.getTime()) {
      throw new AccountDeletionError(
        "deletion_expired",
        "The deletion grace period has ended; this account can no longer be restored.",
      );
    }
  }
  return state;
}

export async function purgeExpiredAccount(userId: string): Promise<boolean> {
  const account = await db.userAccount.findUnique({
    where: { userId },
    select: {
      accountStatus: true,
      deletionDeadlineAt: true,
      candidateProfile: {
        select: { resumes: { select: { storageKey: true } } },
      },
      sessions: {
        select: { recordings: { select: { storageKey: true } } },
      },
    },
  });
  if (!account) return false;
  if (account.accountStatus !== "pending_deletion") return false;
  if (!account.deletionDeadlineAt || account.deletionDeadlineAt.getTime() > Date.now()) {
    return false;
  }

  const storageKeys = [
    ...(account.candidateProfile?.resumes.map((resume) => resume.storageKey) ?? []),
    ...account.sessions.flatMap((session) =>
      session.recordings.map((recording) => recording.storageKey),
    ),
  ];
  // Conditional delete: if the owner cancelled the request (or a new request
  // replaced the observed deadline) between the read and this write, nothing
  // is removed and the new account state wins.
  const deleted = await db.userAccount.deleteMany({
    where: {
      userId,
      accountStatus: "pending_deletion",
      deletionDeadlineAt: account.deletionDeadlineAt,
    },
  });
  if (deleted.count === 0) return false;

  const objectStore = getObjectStore();
  for (const storageKey of storageKeys) {
    try {
      await objectStore.deleteObject(storageKey);
    } catch {
      // The account row is already gone; the key is no longer reachable from
      // the database. Durable retry queues are tracked in docs/RISKS.md.
      console.error("account purge: object deletion failed after account removal");
    }
  }
  return true;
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
