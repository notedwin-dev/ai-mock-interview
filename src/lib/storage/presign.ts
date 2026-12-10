import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createNeonClient } from "@neon/sdk";

/**
 * Short-lived direct-to-bucket URLs for review recordings.
 *
 * The browser uploads straight to Neon Object Storage, so neither the request
 * nor the response passes through a serverless function and the ~4.5 MB limit
 * no longer applies. Signed URLs come from the Neon TypeScript SDK, which asks
 * the Neon API to presign against the project and branch that own the bucket;
 * the storage master credentials never leave the server.
 */

const UPLOAD_EXPIRES_SECONDS = 15 * 60;
const DOWNLOAD_EXPIRES_SECONDS = 10 * 60;

let cachedNeon: ReturnType<typeof createNeonClient> | null | undefined;
let cachedS3: S3Client | null | undefined;

export function recordingBucket(): string | null {
  return process.env["STORAGE_S3_BUCKET"]?.trim() || null;
}

function storageEndpoint(): string | null {
  return (
    process.env["STORAGE_S3_ENDPOINT"]?.trim() ||
    process.env["AWS_ENDPOINT_URL_S3"]?.trim() ||
    null
  );
}

/**
 * The branch id Neon documents for the bucket. It is either configured
 * explicitly or copied from the branch-scoped storage endpoint, whose host
 * starts with `br-...` (`br-<name>-<id>.storage.<region>.neon.tech`).
 */
export function neonBranchId(): string | null {
  const configured = process.env["NEON_BRANCH_ID"]?.trim();
  if (configured) return configured;
  const endpoint = storageEndpoint();
  if (!endpoint) return null;
  try {
    const host = new URL(endpoint).hostname;
    const first = host.split(".")[0];
    return first?.startsWith("br-") ? first : null;
  } catch {
    return null;
  }
}

function neonClient(): ReturnType<typeof createNeonClient> | null {
  if (cachedNeon !== undefined) return cachedNeon;
  const apiKey = process.env["NEON_API_KEY"]?.trim();
  if (!apiKey) {
    cachedNeon = null;
    return cachedNeon;
  }
  cachedNeon = createNeonClient({ apiKey });
  return cachedNeon;
}

function s3Client(): S3Client | null {
  if (cachedS3 !== undefined) return cachedS3;
  const endpoint = storageEndpoint();
  if (!endpoint) {
    cachedS3 = null;
    return cachedS3;
  }
  cachedS3 = new S3Client({
    region:
      process.env["STORAGE_S3_REGION"]?.trim() ||
      process.env["AWS_REGION"]?.trim() ||
      "us-east-1",
    endpoint,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return cachedS3;
}

export interface PresignedUpload {
  url: string;
  method: string;
  headers: Record<string, string>;
  expiresIn: number;
}

interface PresignData {
  url: string;
  method?: string;
  headers?: Record<string, string>;
}

/**
 * The SDK returns the payload directly or wrapped in an outcome object,
 * depending on how the client was created; accept both shapes.
 */
function presignData(outcome: unknown): PresignData | null {
  if (!outcome || typeof outcome !== "object") return null;
  const direct = outcome as { url?: unknown };
  if (typeof direct.url === "string") return outcome as PresignData;
  const wrapped = (outcome as { data?: unknown }).data;
  if (wrapped && typeof wrapped === "object") {
    const inner = wrapped as { url?: unknown };
    if (typeof inner.url === "string") return wrapped as PresignData;
  }
  return null;
}

function presignTarget(): { client: ReturnType<typeof createNeonClient>; projectId: string; branchId: string; bucketName: string } | null {
  const client = neonClient();
  const projectId = process.env["NEON_PROJECT_ID"]?.trim();
  const branchId = neonBranchId();
  const bucketName = recordingBucket();
  if (!client || !projectId || !branchId || !bucketName) return null;
  return { client, projectId, branchId, bucketName };
}

export async function presignRecordingUpload(
  storageKey: string,
  contentType: string,
): Promise<PresignedUpload | null> {
  const target = presignTarget();
  if (!target) return null;
  try {
    const data = presignData(
      await target.client.storage.objects.presign({
        projectId: target.projectId,
        branchId: target.branchId,
        bucketName: target.bucketName,
        objectKey: storageKey,
        operation: "upload",
        content_type: contentType,
        expires_in_seconds: UPLOAD_EXPIRES_SECONDS,
      }),
    );
    if (!data) return null;
    return {
      url: data.url,
      method: data.method || "PUT",
      headers: data.headers ?? {},
      expiresIn: UPLOAD_EXPIRES_SECONDS,
    };
  } catch {
    // Fall back to the single-request upload rather than failing the recording.
    return null;
  }
}

export async function presignRecordingDownload(
  storageKey: string,
  fileName: string,
): Promise<string | null> {
  const target = presignTarget();
  if (!target) return null;
  try {
    const data = presignData(
      await target.client.storage.objects.presign({
        projectId: target.projectId,
        branchId: target.branchId,
        bucketName: target.bucketName,
        objectKey: storageKey,
        operation: "download",
        expires_in_seconds: DOWNLOAD_EXPIRES_SECONDS,
      }),
    );
    void fileName;
    return data?.url ?? null;
  } catch {
    return null;
  }
}

/** Size of an uploaded object, or null when it does not exist. */
export async function recordingObjectSize(
  storageKey: string,
): Promise<number | null> {
  const client = s3Client();
  const bucket = recordingBucket();
  if (!client || !bucket) return null;
  try {
    const head = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: storageKey }),
    );
    return head.ContentLength ?? null;
  } catch {
    return null;
  }
}
