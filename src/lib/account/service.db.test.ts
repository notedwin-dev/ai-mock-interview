import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { db as appDb } from "@/lib/db";
import {
  cancelAccountDeletion,
  exportAccountData,
  purgeExpiredAccount,
  purgeExpiredAccounts,
} from "./service";

/**
 * Integration coverage for the account export (FR-AUTH deletion grace): the
 * export must succeed against the real schema and include profile, resume
 * metadata and interviews without ever selecting provider credentials. The
 * mocked unit test cannot catch a drifted column or a serialisation failure.
 */

const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

d("account export (integration)", () => {
  let db: PrismaClient;
  let storageRoot: string;

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }) });
  });

  beforeAll(async () => {
    // Point the real local-volume store at a temp root; the purge test below
    // proves resume bytes are removed, not just database rows.
    storageRoot = await mkdtemp(path.join(tmpdir(), "aimis-test-storage-"));
    process.env["STORAGE_LOCAL_ROOT"] = storageRoot;
  });

  afterAll(async () => {
    delete process.env["STORAGE_LOCAL_ROOT"];
    await rm(storageRoot, { recursive: true, force: true });
    await db.$disconnect();
  });

  it("exports account, profile, resume metadata and sessions without credentials", async () => {
    const account = await db.userAccount.create({
      data: {
        email: `export-${Date.now().toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });

    try {
      await db.candidateProfile.create({
        data: {
          userId: account.userId,
          displayName: "Export Test",
          skillsJson: ["TypeScript"],
          educationJson: [],
          experienceJson: [],
          portfolioLinksJson: [],
        },
      });
      await db.candidateResume.create({
        data: {
          profileUserId: account.userId,
          originalFileName: "export.pdf",
          storageKey: `resumes/${account.userId}/export`,
          mimeType: "application/pdf",
          fileSizeBytes: 2048n,
        },
      });

      const exported = (await exportAccountData(account.userId)) as {
        account: { email: string };
        resumes: Array<{ fileSizeBytes: number }>;
        sessions: unknown[];
      } & Record<string, unknown>;

      expect(exported.account.email).toBe(account.email);
      expect(exported.resumes).toHaveLength(1);
      expect(exported.resumes[0]!.fileSizeBytes).toBe(2048);
      expect(exported.sessions).toEqual([]);
      // BigInt must not survive into the JSON attachment the route builds.
      expect(() =>
        JSON.stringify(exported, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      ).not.toThrow();
      // Provider credentials are deliberately excluded from the export.
      expect(exported).not.toHaveProperty("providerConfigurations");
      expect(JSON.stringify(exported)).not.toContain("encryptedApiKey");
    } finally {
      await db.userAccount.delete({ where: { userId: account.userId } });
    }
  });

  it("permanently purges an expired pending account, its rows and resume bytes", async () => {
    const account = await db.userAccount.create({
      data: {
        email: `purge-${Date.now().toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
    });
    await db.candidateProfile.create({
      data: {
        userId: account.userId,
        displayName: "Purge Test",
        skillsJson: [],
        educationJson: [],
        experienceJson: [],
        portfolioLinksJson: [],
      },
    });
    const storageKey = `resumes/${account.userId}/${randomUUID()}`;
    const filePath = path.join(storageRoot, ...storageKey.split("/"));
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "resume-bytes");
    await db.candidateResume.create({
      data: {
        profileUserId: account.userId,
        originalFileName: "purge.pdf",
        storageKey,
        mimeType: "application/pdf",
        fileSizeBytes: 12n,
      },
    });

    await expect(purgeExpiredAccount(account.userId)).resolves.toBe(true);
    expect(await db.userAccount.findUnique({ where: { userId: account.userId } })).toBeNull();
    expect(await db.candidateProfile.findUnique({ where: { userId: account.userId } })).toBeNull();
    expect(await db.candidateResume.count({ where: { profileUserId: account.userId } })).toBe(0);
    await expect(access(filePath)).rejects.toThrow();
    // A second purge is a no-op (idempotent background retry).
    await expect(purgeExpiredAccount(account.userId)).resolves.toBe(false);
  });

  it("refuses a cancellation that arrives after the purge claimed the row", async () => {
    const account = await db.userAccount.create({
      data: {
        email: `purge-claimed-${Date.now().toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
        // Simulates a purge that has already fenced cancellation and may be
        // deleting stored objects outside its transaction.
        purgeStartedAt: new Date(Date.now() - 1_000),
      },
    });
    await db.candidateProfile.create({
      data: {
        userId: account.userId,
        displayName: "Claimed Purge",
        skillsJson: [],
        educationJson: [],
        experienceJson: [],
        portfolioLinksJson: [],
      },
    });
    const storageKey = `resumes/${account.userId}/${randomUUID()}`;
    const filePath = path.join(storageRoot, ...storageKey.split("/"));
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "claimed-resume-bytes");
    await db.candidateResume.create({
      data: {
        profileUserId: account.userId,
        originalFileName: "claimed.pdf",
        storageKey,
        mimeType: "application/pdf",
        fileSizeBytes: 20n,
      },
    });

    try {
      // A cancel racing the purge must not reactivate the row. The resumed
      // purge then proves the claim is retryable rather than a dead end.
      await expect(cancelAccountDeletion(account.userId)).rejects.toMatchObject({
        code: "deletion_expired",
      });
      const claimed = await db.userAccount.findUnique({ where: { userId: account.userId } });
      expect(claimed?.accountStatus).toBe("pending_deletion");
      expect(claimed?.purgeStartedAt).not.toBeNull();

      await expect(purgeExpiredAccount(account.userId)).resolves.toBe(true);
      expect(await db.userAccount.findUnique({ where: { userId: account.userId } })).toBeNull();
      expect(await db.candidateResume.count({ where: { profileUserId: account.userId } })).toBe(0);
      await expect(access(filePath)).rejects.toThrow();
    } finally {
      await db.userAccount.deleteMany({ where: { userId: account.userId } });
    }
  });

  it("keeps an expired row pending when the row delete fails and finishes on retry", async () => {
    const account = await db.userAccount.create({
      data: {
        email: `purge-retry-${Date.now().toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
      },
    });
    await db.candidateProfile.create({
      data: {
        userId: account.userId,
        displayName: "Retry Test",
        skillsJson: [],
        educationJson: [],
        experienceJson: [],
        portfolioLinksJson: [],
      },
    });
    const storageKey = `resumes/${account.userId}/${randomUUID()}`;
    const filePath = path.join(storageRoot, ...storageKey.split("/"));
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, "resume-bytes");
    await db.candidateResume.create({
      data: {
        profileUserId: account.userId,
        originalFileName: "retry.pdf",
        storageKey,
        mimeType: "application/pdf",
        fileSizeBytes: 12n,
      },
    });

    // The claim transaction must succeed, then the final row-delete transaction
    // fails after the objects are already gone: the row must stay pending with
    // its claim recorded, and the retry must still finish.
    const originalTransaction = appDb.$transaction.bind(appDb);
    let transactionCalls = 0;
    const transactionSpy = vi.spyOn(appDb, "$transaction").mockImplementation(((
      fn: Parameters<typeof originalTransaction>[0],
      options?: Parameters<typeof originalTransaction>[1],
    ) => {
      transactionCalls += 1;
      if (transactionCalls > 1) {
        return Promise.reject(new Error("simulated row-delete failure"));
      }
      return originalTransaction(fn, options);
    }) as never);
    try {
      await expect(purgeExpiredAccount(account.userId)).rejects.toThrow(
        "simulated row-delete failure",
      );
    } finally {
      transactionSpy.mockRestore();
    }

    await expect(access(filePath)).rejects.toThrow();
    const afterFailure = await db.userAccount.findUnique({ where: { userId: account.userId } });
    expect(afterFailure?.accountStatus).toBe("pending_deletion");
    expect(afterFailure?.purgeStartedAt).not.toBeNull();

    // The retry re-issues the idempotent deletes and removes the row.
    await expect(purgeExpiredAccount(account.userId)).resolves.toBe(true);
    expect(await db.userAccount.findUnique({ where: { userId: account.userId } })).toBeNull();
    expect(await db.candidateResume.count({ where: { profileUserId: account.userId } })).toBe(0);
  });

  it("sweeps expired accounts but leaves active and not-yet-due accounts alone", async () => {
    const now = Date.now();
    const expired = await db.userAccount.create({
      data: {
        email: `sweep-expired-${now.toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(now - 8 * 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(now - 60 * 60 * 1000),
      },
    });
    const notYetDue = await db.userAccount.create({
      data: {
        email: `sweep-pending-${now.toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
        accountStatus: "pending_deletion",
        deletionRequestedAt: new Date(now - 24 * 60 * 60 * 1000),
        deletionDeadlineAt: new Date(now + 2 * 24 * 60 * 60 * 1000),
      },
    });
    const active = await db.userAccount.create({
      data: {
        email: `sweep-active-${now.toString(36)}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });

    try {
      const result = await purgeExpiredAccounts(200);

      expect(result.failed).toBe(0);
      expect(result.purged).toBeGreaterThanOrEqual(1);
      expect(await db.userAccount.findUnique({ where: { userId: expired.userId } })).toBeNull();
      expect(await db.userAccount.findUnique({ where: { userId: notYetDue.userId } })).not.toBeNull();
      expect(await db.userAccount.findUnique({ where: { userId: active.userId } })).not.toBeNull();
    } finally {
      await db.userAccount.deleteMany({
        where: { userId: { in: [notYetDue.userId, active.userId] } },
      });
    }
  });
});
