/**
 * Recording policy shared by the browser recorder, the storage service and the
 * upload route. Kept free of server-only imports so the waiting room and the
 * interview room can both read the same consent and retention values.
 *
 * The camera stream is recorded only for the candidate's own review. It is
 * never sent to an AI provider, and the server stores it for a fixed window.
 */
export const RECORDING_CONSENT_VERSION = "2026-12-09";

/** Recordings older than this are removed by the scheduled purge. */
export const RECORDING_RETENTION_HOURS = 24;

/** Hard cap on one upload; the browser recorder aims well below this. */
export const RECORDING_MAX_BYTES = 15 * 1024 * 1024;

export const RECORDING_MIME_TYPES = ["video/webm", "video/mp4"] as const;

export type RecordingMimeType = (typeof RECORDING_MIME_TYPES)[number];

export type RecordingErrorCode =
  | "not_found"
  | "invalid_input"
  | "file_too_large"
  | "unsupported_type";

/** Typed failure at the recording boundary; routes map it to a stable status. */
export class RecordingError extends Error {
  constructor(
    readonly code: RecordingErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RecordingError";
  }
}

/**
 * Collapse a browser MIME string (which may carry `;codecs=...`) to the base
 * video container the storage layer accepts. Anything else is refused rather
 * than stored under a misleading type.
 */
export function normalizeRecordingMimeType(
  value: string | null | undefined,
): RecordingMimeType | null {
  if (!value) return null;
  const base = value.split(";")[0]?.trim().toLowerCase();
  if (base === "video/webm") return "video/webm";
  if (base === "video/mp4") return "video/mp4";
  return null;
}
