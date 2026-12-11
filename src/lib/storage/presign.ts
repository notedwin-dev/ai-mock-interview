import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/**
 * Short-lived direct-to-bucket URLs for review recordings.
 *
 * The browser uploads straight to Neon Object Storage, so neither the request
 * nor the response passes through a serverless function and the ~4.5 MB limit
 * no longer applies. Neon speaks S3 with SigV4 and path-style addressing; the
 * bucket credentials come from the Neon-deployed branch environment.
 */

const UPLOAD_EXPIRES_SECONDS = 15 * 60;
const DOWNLOAD_EXPIRES_SECONDS = 10 * 60;

let cached: S3Client | null | undefined;

export function recordingBucket(): string | null {
  return process.env["STORAGE_S3_BUCKET"]?.trim() || null;
}

function presignClient(): S3Client | null {
  if (cached !== undefined) return cached;
  const bucket = recordingBucket();
  const endpoint =
    process.env["STORAGE_S3_ENDPOINT"]?.trim() ||
    process.env["AWS_ENDPOINT_URL_S3"]?.trim();
  if (!bucket || !endpoint) {
    cached = null;
    return cached;
  }
  cached = new S3Client({
    region:
      process.env["STORAGE_S3_REGION"]?.trim() ||
      process.env["AWS_REGION"]?.trim() ||
      "us-east-1",
    endpoint,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
  return cached;
}

export interface PresignedUpload {
  url: string;
  method: string;
  headers: Record<string, string>;
  expiresIn: number;
}

export async function presignRecordingUpload(
  storageKey: string,
  contentType: string,
): Promise<PresignedUpload | null> {
  const client = presignClient();
  const bucket = recordingBucket();
  if (!client || !bucket) return null;
  const url = await getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      ContentType: contentType,
    }),
    { expiresIn: UPLOAD_EXPIRES_SECONDS },
  );
  return {
    url,
    method: "PUT",
    headers: { "content-type": contentType },
    expiresIn: UPLOAD_EXPIRES_SECONDS,
  };
}

export async function presignRecordingDownload(
  storageKey: string,
  fileName: string,
): Promise<string | null> {
  const client = presignClient();
  const bucket = recordingBucket();
  if (!client || !bucket) return null;
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      ResponseContentDisposition: `inline; filename="${fileName}"`,
    }),
    { expiresIn: DOWNLOAD_EXPIRES_SECONDS },
  );
}

/** Size of an uploaded object, or null when it does not exist. */
export async function recordingObjectSize(
  storageKey: string,
): Promise<number | null> {
  const client = presignClient();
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
