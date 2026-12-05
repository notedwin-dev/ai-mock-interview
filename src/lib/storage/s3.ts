import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ObjectStore } from "./types";

/**
 * S3-compatible ObjectStore backend (docs/ARCHITECTURE.md §8) for deployments
 * whose filesystem is ephemeral (Vercel) while the database is hosted. The
 * local volume stays the default for development and container deploys.
 *
 * Credentials are never passed in code: the SDK's default provider chain reads
 * `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (or a task role) server-side.
 * Only the bucket, endpoint and region are configured here.
 *
 * Keys are validated with the same fail-closed rules as the local volume so a
 * bad key can never address another tenant's object; the bucket is private and
 * objects are streamed only through authenticated route handlers.
 */

export interface S3StoreConfig {
  bucket: string;
  region: string;
  /** Custom endpoint for S3-compatible providers (e.g. Neon object storage). */
  endpoint?: string;
  forcePathStyle?: boolean;
}

/** Minimal client surface so tests can inject a fake without network access. */
type S3Sender = Pick<S3Client, "send">;

function assertKey(key: string): void {
  if (key.length === 0 || key.length > 500) {
    throw new Error("Invalid storage key.");
  }
  if (key !== key.trim() || /[\u0000-\u001f\u007f]/.test(key) || key.includes("\\")) {
    throw new Error("Invalid storage key.");
  }
  const segments = key.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error("Invalid storage key.");
  }
}

function isMissing(error: unknown): boolean {
  const candidate = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    candidate?.name === "NoSuchKey" ||
    candidate?.name === "NotFound" ||
    candidate?.$metadata?.httpStatusCode === 404
  );
}

export function createS3Store(config: S3StoreConfig, client?: S3Sender): ObjectStore {
  const sender: S3Sender =
    client ??
    new S3Client({
      region: config.region,
      ...(config.endpoint ? { endpoint: config.endpoint } : {}),
      ...(config.forcePathStyle ? { forcePathStyle: true } : {}),
    });

  return {
    async putObject(key, bytes) {
      assertKey(key);
      await sender.send(
        new PutObjectCommand({
          Bucket: config.bucket,
          Key: key,
          Body: bytes,
          ContentType: "application/octet-stream",
        }),
      );
    },

    async getObject(key) {
      assertKey(key);
      try {
        const result = await sender.send(
          new GetObjectCommand({ Bucket: config.bucket, Key: key }),
        );
        const body = result.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
        if (!body?.transformToByteArray) {
          throw new Error("Object body is not readable.");
        }
        return new Uint8Array(await body.transformToByteArray());
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },

    async deleteObject(key) {
      assertKey(key);
      try {
        await sender.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
      } catch (error) {
        if (isMissing(error)) return; // idempotent by contract
        throw error;
      }
    },
  };
}
