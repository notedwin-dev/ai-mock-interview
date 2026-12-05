import path from "node:path";
import { createLocalVolumeStore } from "./local-volume";
import { createS3Store } from "./s3";
import type { ObjectStore } from "./types";

/**
 * Object-store factory (docs/ARCHITECTURE.md §8). Two backends:
 *
 * - local volume (default, MVP) rooted at `STORAGE_LOCAL_ROOT`;
 * - S3-compatible bucket when `STORAGE_S3_BUCKET` is set, for deployments with
 *   an ephemeral filesystem (Vercel) and hosted Postgres (Neon object storage).
 *
 * Storage roots are resolved at first use so unit tests never require the
 * directory to exist. Credentials come from the SDK's default provider chain;
 * only the bucket/endpoint/region are read here.
 */

let store: ObjectStore | undefined;

function selectedStore(): ObjectStore {
  const bucket = process.env["STORAGE_S3_BUCKET"]?.trim();
  if (bucket) {
    const endpoint =
      process.env["STORAGE_S3_ENDPOINT"]?.trim() || process.env["AWS_ENDPOINT_URL_S3"]?.trim();
    // Custom endpoints (Neon object storage) serve buckets on the same host and
    // their TLS certificate only covers *.storage.<region>.neon.tech, so the
    // virtual-hosted form ("bucket.host") fails certificate validation. Path
    // style is therefore the default whenever an endpoint is configured; set
    // STORAGE_S3_FORCE_PATH_STYLE=false for providers that require subdomains.
    const pathStyleSetting = process.env["STORAGE_S3_FORCE_PATH_STYLE"]?.trim();
    const forcePathStyle =
      pathStyleSetting === undefined || pathStyleSetting === ""
        ? Boolean(endpoint)
        : pathStyleSetting === "true";
    return createS3Store({
      bucket,
      region: process.env["STORAGE_S3_REGION"]?.trim() || process.env["AWS_REGION"]?.trim() || "us-east-1",
      ...(endpoint ? { endpoint } : {}),
      forcePathStyle,
    });
  }
  const configured = process.env["STORAGE_LOCAL_ROOT"]?.trim() || "./storage";
  // STORAGE_LOCAL_ROOT is operator-controlled (docker volume or a test temp
  // directory), so the resolved path cannot be static. Without the hint,
  // Turbopack treats the lookup as unbounded and traces the whole project into
  // the server bundle of every route that imports this module; the ignore hint
  // is Turbopack's documented opt-out for a deliberately dynamic path.
  return createLocalVolumeStore(path.resolve(/*turbopackIgnore: true*/ configured));
}

export function getObjectStore(): ObjectStore {
  if (store) return store;
  store = selectedStore();
  return store;
}

export type { ObjectStore } from "./types";
export { buildResumeStorageKey } from "./local-volume";
