import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { db as appDb } from "@/lib/db";
import { exportAccountData, purgeExpiredAccount, purgeExpiredAccounts } from "./service";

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

    // Objects are removed before the row transaction now, so simulate the row
    // delete failing after that storage progress: the byte is gone, the row
    // must stay pending, and the retry must still finish.
    const transactionSpy = vi
      .spyOn(appDb, "$transaction")
      .mockRejectedValueOnce(new Error("simulated row-delete failure"));
    try {
      await expect(purgeExpiredAccount(account.userId)).rejects.toThrow(
        "simulated row-delete failure",
      );
    } finally {
      transactionSpy.mockRestore();
    }

    await expect(access(filePath)).rejects.toThrow();
    expect(
      (await db.userAccount.findUnique({ where: { userId: account.userId } }))?.accountStatus,
    ).toBe("pending_deletion");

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
