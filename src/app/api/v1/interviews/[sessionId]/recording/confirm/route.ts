import { z } from "zod";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import {
  RECORDING_CONSENT_VERSION,
  RECORDING_MAX_BYTES,
  RECORDING_RETENTION_HOURS,
  normalizeRecordingMimeType,
} from "@/lib/interview/recording-policy";
import { registerRecording } from "@/lib/interview/recordings";
import { recordingObjectSize } from "@/lib/storage/presign";

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
const CONSENT_CLOCK_SKEW_MS = 5 * 60 * 1000;

const confirmSchema = z
  .object({
    storageKey: z.string().min(1).max(500),
    mimeType: z.string().min(1).max(80),
    consentedAt: z.string().min(1).max(40),
    consentVersion: z.string().min(1).max(40),
  })
  .strict();

/**
 * POST /api/v1/interviews/[sessionId]/recording/confirm
 *
 * Records the row for an object the browser already uploaded. The object is
 * measured on the server, so a client cannot claim a different size, and the
 * key must belong to this owner and session.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/recording/confirm">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) {
    return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  }
  const { sessionId } = await ctx.params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "invalid_input", "The request body must be JSON.");
  }
  const parsed = confirmSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(400, "invalid_input", "The upload confirmation is invalid.");
  }
  if (parsed.data.consentVersion !== RECORDING_CONSENT_VERSION) {
    return jsonError(
      400,
      "invalid_input",
      "The recording consent is missing or out of date.",
    );
  }
  const consentedAt = new Date(parsed.data.consentedAt);
  if (
    Number.isNaN(consentedAt.getTime()) ||
    consentedAt.getTime() > Date.now() + CONSENT_CLOCK_SKEW_MS ||
    consentedAt.getTime() <
      Date.now() - RECORDING_RETENTION_HOURS * MILLISECONDS_PER_HOUR
  ) {
    return jsonError(
      400,
      "invalid_input",
      "The recording consent timestamp is missing or invalid.",
    );
  }
  const mimeType = normalizeRecordingMimeType(parsed.data.mimeType);
  if (!mimeType) {
    return jsonError(
      415,
      "unsupported_type",
      "Only WebM and MP4 video recordings are accepted.",
    );
  }

  const size = await recordingObjectSize(parsed.data.storageKey);
  if (size === null || size <= 0) {
    return jsonError(
      400,
      "upload_missing",
      "The recording was not uploaded; try again.",
    );
  }
  if (size > RECORDING_MAX_BYTES) {
    return jsonError(
      413,
      "file_too_large",
      "The recording is larger than the upload limit.",
    );
  }

  try {
    const saved = await registerRecording(account.account.userId, sessionId, {
      storageKey: parsed.data.storageKey,
      mimeType,
      fileSizeBytes: size,
      consentedAt,
      consentVersion: parsed.data.consentVersion,
    });
    return Response.json(
      { recordingId: saved.recordingId },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
