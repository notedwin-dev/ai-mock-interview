import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { getObjectStore } from "@/lib/storage";

import { RECORDING_CONSENT_VERSION } from "./recording-policy";
import {
  listOwnRecording,
  purgeExpiredRecordings,
  readOwnRecording,
  saveRecording,
} from "./recordings";

/**
 * Integration coverage for the MediaRecording writer, reader and 24-hour
 * sweep against TEST_DATABASE_URL. Skipped when the variable is unset so the
 * default suite stays hermetic. Objects go to a throwaway local root, never
 * the repository's ./storage.
 */

const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

const TABLES = [
  `"media_recording"`,
  `"interview_session"`,
  `"interview_category"`,
  `"user_account"`,
];

const BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03]);

let db: PrismaClient;
let previousStorageRoot: string | undefined;
let previousS3Bucket: string | undefined;
let storageRoot: string;

d("interview recordings (integration)", () => {
  beforeAll(() => {
    db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }),
    });
    previousStorageRoot = process.env["STORAGE_LOCAL_ROOT"];
    previousS3Bucket = process.env["STORAGE_S3_BUCKET"];
    delete process.env["STORAGE_S3_BUCKET"];
    storageRoot = path.join(tmpdir(), `aimis-recordings-${randomUUID()}`);
    process.env["STORAGE_LOCAL_ROOT"] = storageRoot;
  });

  afterAll(async () => {
    await db.$disconnect();
    rmSync(storageRoot, { recursive: true, force: true });
    if (previousStorageRoot === undefined) delete process.env["STORAGE_LOCAL_ROOT"];
    else process.env["STORAGE_LOCAL_ROOT"] = previousStorageRoot;
    if (previousS3Bucket !== undefined) process.env["STORAGE_S3_BUCKET"] = previousS3Bucket;
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
    rmSync(storageRoot, { recursive: true, force: true });
  });

  let userSeq = 0;
  async function createUser(): Promise<string> {
    const account = await db.userAccount.create({
      data: {
        email: `recording-${Date.now().toString(36)}-${++userSeq}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });
    return account.userId;
  }

  async function createSession(userId: string): Promise<string> {
    const category = await db.interviewCategory.create({
      data: {
        categoryCode: `rec-${++userSeq}`,
        categoryName: "Recording",
        displayOrder: 1,
      },
    });
    const session = await db.interviewSession.create({
      data: {
        userId,
        jobRole: "Backend Engineer",
        categoryId: category.categoryId,
        categoryCodeSnapshot: category.categoryCode,
        categoryNameSnapshot: category.categoryName,
        evaluationMode: "balanced",
        runtimeMode: "preset_realtime",
        providerRouteSnapshot: { providerType: "preset", capability: "realtime" },
        interviewerPromptVersion: "test",
        status: "completed",
      },
    });
    return session.sessionId;
  }

  function input() {
    return {
      bytes: BYTES,
      mimeType: "video/webm",
      consentedAt: new Date(),
      consentVersion: RECORDING_CONSENT_VERSION,
    };
  }

  it("saves and reads a recording for its owner only", async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);

    const saved = await saveRecording(userId, sessionId, input());

    const row = await db.mediaRecording.findUniqueOrThrow({
      where: { recordingId: saved.recordingId },
    });
    expect(row).toMatchObject({
      sessionId,
      mediaType: "video",
      mimeType: "video/webm",
      deletionStatus: "pending",
      consentVersion: RECORDING_CONSENT_VERSION,
    });
    expect(row.storageKey).toMatch(
      new RegExp(`^recordings/${userId}/${sessionId}/`),
    );
    expect(row.fileSizeBytes).toBe(BigInt(BYTES.byteLength));
    expect(row.expiresAt).not.toBeNull();
    expect(row.recordingCompletedAt).not.toBeNull();

    const listed = await listOwnRecording(userId, sessionId);
    expect(listed).toMatchObject({
      recordingId: saved.recordingId,
      mimeType: "video/webm",
      fileSizeBytes: BYTES.byteLength,
    });
    expect(listed?.expiresAt?.getTime()).toBe(row.expiresAt?.getTime());

    const downloaded = await readOwnRecording(userId, sessionId);
    expect(downloaded?.recordingId).toBe(saved.recordingId);
    expect(downloaded?.bytes).toEqual(BYTES);
  });

  it("rejects a session owned by another user as not found", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    const sessionId = await createSession(owner);

    await expect(
      saveRecording(stranger, sessionId, input()),
    ).rejects.toMatchObject({ code: "not_found" });

    expect(await listOwnRecording(stranger, sessionId)).toBeNull();
    expect(await readOwnRecording(stranger, sessionId)).toBeNull();
    expect(await db.mediaRecording.count()).toBe(0);
    expect(
      await getObjectStore().getObject(
        `recordings/${stranger}/${sessionId}/${randomUUID()}`,
      ),
    ).toBeNull();
  });

  it("purges only expired recordings and removes their objects", async () => {
    const userId = await createUser();
    const expiredSession = await createSession(userId);
    const liveSession = await createSession(userId);

    const expired = await saveRecording(userId, expiredSession, input());
    const live = await saveRecording(userId, liveSession, input());

    const expiredRow = await db.mediaRecording.findUniqueOrThrow({
      where: { recordingId: expired.recordingId },
    });
    await db.mediaRecording.update({
      where: { recordingId: expired.recordingId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const liveRow = await db.mediaRecording.findUniqueOrThrow({
      where: { recordingId: live.recordingId },
    });

    const store = getObjectStore();
    expect(await store.getObject(expiredRow.storageKey)).toEqual(BYTES);

    const first = await purgeExpiredRecordings();
    expect(first).toEqual({ scanned: 1, purged: 1, failed: 0 });
    expect(
      await db.mediaRecording.findUnique({ where: { recordingId: expired.recordingId } }),
    ).toBeNull();
    expect(await store.getObject(expiredRow.storageKey)).toBeNull();

    expect(
      await db.mediaRecording.findUnique({ where: { recordingId: live.recordingId } }),
    ).not.toBeNull();
    expect(await store.getObject(liveRow.storageKey)).toEqual(BYTES);

    const second = await purgeExpiredRecordings();
    expect(second).toEqual({ scanned: 0, purged: 0, failed: 0 });
  });

  it("bounds the sweep and leaves the rest for the next run", async () => {
    const userId = await createUser();
    const sessionId = await createSession(userId);
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const saved = await saveRecording(userId, sessionId, input());
      ids.push(saved.recordingId);
    }
    await db.mediaRecording.updateMany({
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const first = await purgeExpiredRecordings(2);
    expect(first).toEqual({ scanned: 2, purged: 2, failed: 0 });
    expect(await db.mediaRecording.count()).toBe(1);

    const second = await purgeExpiredRecordings(2);
    expect(second).toEqual({ scanned: 1, purged: 1, failed: 0 });
    expect(await db.mediaRecording.count()).toBe(0);
  });
});
