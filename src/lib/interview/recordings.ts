import { randomUUID } from "node:crypto";

import { db } from "@/lib/db";
import { getObjectStore } from "@/lib/storage";

import {
  RECORDING_MAX_BYTES,
  RECORDING_RETENTION_HOURS,
  RecordingError,
  normalizeRecordingMimeType,
  type RecordingMimeType,
} from "./recording-policy";

export { RECORDING_RETENTION_HOURS };

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
const PURGE_DELETE_TIMEOUT_MS = 10_000;
const PURGE_DEFAULT_LIMIT = 50;
const PURGE_MAX_LIMIT = 200;

export interface SaveRecordingInput {
  bytes: Uint8Array;
  mimeType: string;
  consentedAt: Date;
  consentVersion: string;
  recordingStartedAt?: Date;
  recordingCompletedAt?: Date;
  durationSeconds?: number | null;
}

export interface SavedRecording {
  recordingId: string;
}

export interface OwnRecording {
  recordingId: string;
  sessionId: string;
  mimeType: string;
  fileSizeBytes: number | null;
  consentedAt: Date;
  consentVersion: string;
  recordingStartedAt: Date;
  recordingCompletedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface OwnRecordingWithBytes extends OwnRecording {
  storageKey: string;
  bytes: Uint8Array;
}

export interface PurgeRecordingsResult {
  scanned: number;
  purged: number;
  failed: number;
}

/**
 * Storage keys are per-upload unique, so re-saving can never overwrite an
 * earlier recording. The user and session prefixes keep account deletion and
 * ownership checks cheap.
 */
export function buildRecordingStorageKey(
  userId: string,
  sessionId: string,
): string {
  return `recordings/${userId}/${sessionId}/${randomUUID()}`;
}

function bigintToNumber(value: bigint | null): number | null {
  if (value === null) return null;
  return Number(value);
}

function metadataSelect() {
  return {
    recordingId: true,
    sessionId: true,
    mimeType: true,
    fileSizeBytes: true,
    consentedAt: true,
    consentVersion: true,
    recordingStartedAt: true,
    recordingCompletedAt: true,
    expiresAt: true,
    createdAt: true,
  } as const;
}

type MetadataRow = {
  recordingId: string;
  sessionId: string;
  mimeType: string;
  fileSizeBytes: bigint | null;
  consentedAt: Date;
  consentVersion: string;
  recordingStartedAt: Date;
  recordingCompletedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
};

function toMetadata(row: MetadataRow): OwnRecording {
  return {
    recordingId: row.recordingId,
    sessionId: row.sessionId,
    mimeType: row.mimeType,
    fileSizeBytes: bigintToNumber(row.fileSizeBytes),
    consentedAt: row.consentedAt,
    consentVersion: row.consentVersion,
    recordingStartedAt: row.recordingStartedAt,
    recordingCompletedAt: row.recordingCompletedAt,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/**
 * Insert one recording owned through its interview session. The object is
 * written before the row: if the row insert fails, the object is removed so a
 * failed save leaves neither half behind. A foreign session is reported as
 * "not found" rather than "forbidden" so the caller cannot probe ownership.
 */
export interface RegisterRecordingInput {
  storageKey: string;
  mimeType: string;
  fileSizeBytes: number;
  consentedAt: Date;
  consentVersion: string;
  recordingStartedAt?: Date;
  recordingCompletedAt?: Date;
  durationSeconds?: number | null;
}

/**
 * Row-only registration for a recording the browser uploaded straight to the
 * bucket. Ownership and key prefix are checked before the row is written; the
 * object is not touched, so a failed insert can never delete the upload.
 */
export async function registerRecording(
  userId: string,
  sessionId: string,
  input: RegisterRecordingInput,
): Promise<SavedRecording> {
  const mimeType: RecordingMimeType | null = normalizeRecordingMimeType(
    input.mimeType,
  );
  if (!mimeType) {
    throw new RecordingError(
      "unsupported_type",
      "Only WebM and MP4 video recordings are accepted.",
    );
  }
  if (input.fileSizeBytes <= 0) {
    throw new RecordingError("invalid_input", "The recording is empty.");
  }
  if (!input.consentVersion.trim()) {
    throw new RecordingError(
      "invalid_input",
      "The recording consent version is required.",
    );
  }
  if (!input.storageKey.startsWith(`recordings/${userId}/${sessionId}/`)) {
    throw new RecordingError("invalid_input", "The recording key is invalid.");
  }

  const session = await db.interviewSession.findFirst({
    where: { sessionId, userId },
    select: { sessionId: true },
  });
  if (!session) {
    throw new RecordingError("not_found", "Interview session not found.");
  }

  const completedAt = input.recordingCompletedAt ?? new Date();
  const row = await db.mediaRecording.create({
    data: {
      sessionId,
      mediaType: "video",
      storageKey: input.storageKey,
      mimeType,
      fileSizeBytes: BigInt(input.fileSizeBytes),
      durationSeconds: input.durationSeconds ?? null,
      consentedAt: input.consentedAt,
      consentVersion: input.consentVersion,
      recordingStartedAt: input.recordingStartedAt ?? input.consentedAt,
      recordingCompletedAt: completedAt,
      expiresAt: new Date(
        completedAt.getTime() + RECORDING_RETENTION_HOURS * MILLISECONDS_PER_HOUR,
      ),
      deletionStatus: "pending",
    },
    select: { recordingId: true },
  });
  return { recordingId: row.recordingId };
}

export async function saveRecording(
  userId: string,
  sessionId: string,
  input: SaveRecordingInput,
): Promise<SavedRecording> {
  const mimeType: RecordingMimeType | null = normalizeRecordingMimeType(
    input.mimeType,
  );
  if (!mimeType) {
    throw new RecordingError(
      "unsupported_type",
      "Only WebM and MP4 video recordings are accepted.",
    );
  }
  if (input.bytes.byteLength <= 0) {
    throw new RecordingError("invalid_input", "The recording is empty.");
  }
  if (input.bytes.byteLength > RECORDING_MAX_BYTES) {
    throw new RecordingError(
      "file_too_large",
      "The recording is larger than the upload limit.",
    );
  }
  if (!input.consentVersion.trim()) {
    throw new RecordingError(
      "invalid_input",
      "The recording consent version is required.",
    );
  }

  const session = await db.interviewSession.findFirst({
    where: { sessionId, userId },
    select: { sessionId: true },
  });
  if (!session) {
    throw new RecordingError("not_found", "Interview session not found.");
  }

  const objectStore = getObjectStore();
  const storageKey = buildRecordingStorageKey(userId, sessionId);
  await objectStore.putObject(storageKey, input.bytes);

  const completedAt = input.recordingCompletedAt ?? new Date();
  try {
    const row = await db.mediaRecording.create({
      data: {
        sessionId,
        mediaType: "video",
        storageKey,
        mimeType,
        fileSizeBytes: BigInt(input.bytes.byteLength),
        durationSeconds: input.durationSeconds ?? null,
        consentedAt: input.consentedAt,
        consentVersion: input.consentVersion,
        recordingStartedAt: input.recordingStartedAt ?? input.consentedAt,
        recordingCompletedAt: completedAt,
        expiresAt: new Date(
          completedAt.getTime() + RECORDING_RETENTION_HOURS * MILLISECONDS_PER_HOUR,
        ),
        deletionStatus: "pending",
      },
      select: { recordingId: true },
    });
    return { recordingId: row.recordingId };
  } catch (error) {
    await objectStore.deleteObject(storageKey).catch(() => undefined);
    throw error;
  }
}

/**
 * The candidate's newest recording that is still stored and not expired, or
 * null. Owner scoping goes through the session relation, so a session borrowed
 * from another account never resolves.
 */
export async function listOwnRecording(
  userId: string,
  sessionId: string,
): Promise<OwnRecording | null> {
  const row = await db.mediaRecording.findFirst({
    where: {
      sessionId,
      deletionStatus: "pending",
      session: { userId },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: "desc" },
    select: metadataSelect(),
  });
  return row ? toMetadata(row) : null;
}

/** Owner-scoped metadata without loading the bytes (for a presigned redirect). */
export async function findOwnRecordingKey(
  userId: string,
  sessionId: string,
): Promise<{ storageKey: string; mimeType: string } | null> {
  const row = await db.mediaRecording.findFirst({
    where: {
      sessionId,
      deletionStatus: "pending",
      session: { userId },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: "desc" },
    select: { storageKey: true, mimeType: true },
  });
  return row ?? null;
}

/** Owner-scoped bytes plus metadata, or null when unavailable. */
export async function readOwnRecording(
  userId: string,
  sessionId: string,
): Promise<OwnRecordingWithBytes | null> {
  const row = await db.mediaRecording.findFirst({
    where: {
      sessionId,
      deletionStatus: "pending",
      session: { userId },
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: "desc" },
    select: {
      ...metadataSelect(),
      storageKey: true,
    },
  });
  if (!row) return null;

  const bytes = await getObjectStore().getObject(row.storageKey);
  if (!bytes) return null;
  return { ...toMetadata(row), storageKey: row.storageKey, bytes };
}

function withTimeout<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("recording purge step timed out")),
      milliseconds,
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Bounded, idempotent retention sweep. Only expired rows are touched; the
 * object is deleted before its row so a failed row delete is retried on the
 * next run instead of leaking an unreachable object. One failed recording is
 * counted and skipped, never retried in the same sweep.
 */
export async function purgeExpiredRecordings(
  limit = PURGE_DEFAULT_LIMIT,
): Promise<PurgeRecordingsResult> {
  const bounded = Math.min(Math.max(limit, 1), PURGE_MAX_LIMIT);
  const now = new Date();
  const rows = await db.mediaRecording.findMany({
    where: { expiresAt: { lte: now } },
    orderBy: { expiresAt: "asc" },
    take: bounded,
    select: { recordingId: true, storageKey: true },
  });

  const objectStore = getObjectStore();
  let purged = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      await withTimeout(
        objectStore.deleteObject(row.storageKey),
        PURGE_DELETE_TIMEOUT_MS,
      );
      const deleted = await db.mediaRecording.deleteMany({
        where: { recordingId: row.recordingId, expiresAt: { lte: new Date() } },
      });
      if (deleted.count > 0) purged += 1;
    } catch {
      failed += 1;
      // The identifier is internal and helps an operator retry one row.
      console.error("Recording purge failed", row.recordingId);
    }
  }

  return { scanned: rows.length, purged, failed };
}
