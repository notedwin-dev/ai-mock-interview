import { db } from "@/lib/db";
import { getObjectStore } from "@/lib/storage";

export const ACCOUNT_DELETION_GRACE_DAYS = 7;
const GRACE_MS = ACCOUNT_DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000;

export interface AccountDeletionState {
  status: string;
  requestedAt: string | null;
  deadlineAt: string | null;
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
  await db.userAccount.updateMany({
    where: { userId, accountStatus: "pending_deletion" },
    data: {
      accountStatus: "active",
      deletionRequestedAt: null,
      deletionDeadlineAt: null,
      deactivatedAt: null,
    },
  });
  const state = await getAccountDeletionState(userId);
  if (!state) throw new Error("Account not found.");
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
  await db.userAccount.delete({ where: { userId } });

  const objectStore = getObjectStore();
  for (const storageKey of storageKeys) {
    try {
      await objectStore.deleteObject(storageKey);
    } catch {
      // The account is already gone; a leftover object has no owner reference.
    }
  }
  return true;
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
