import { z } from "zod";
import { jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import {
  RECORDING_CONSENT_VERSION,
  RECORDING_RETENTION_HOURS,
  normalizeRecordingMimeType,
} from "@/lib/interview/recording-policy";
import { buildRecordingStorageKey } from "@/lib/interview/recordings";
import { presignRecordingUpload } from "@/lib/storage/presign";

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
const CONSENT_CLOCK_SKEW_MS = 5 * 60 * 1000;

const ticketSchema = z
  .object({
    mimeType: z.string().min(1).max(80),
    consentedAt: z.string().min(1).max(40),
    consentVersion: z.string().min(1).max(40),
  })
  .strict();

/**
 * POST /api/v1/interviews/[sessionId]/recording/ticket
 *
 * The browser asks for a short-lived URL and uploads the bytes straight to the
 * bucket, so neither the request nor the playback response is subject to the
 * serverless payload limit. The key is chosen here, never by the browser.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/recording/ticket">,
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
  const parsed = ticketSchema.safeParse(body);
  if (!parsed.success) {
    return jsonError(400, "invalid_input", "The upload request is invalid.");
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

  const storageKey = buildRecordingStorageKey(account.account.userId, sessionId);
  const upload = await presignRecordingUpload(storageKey, mimeType);
  if (!upload) {
    // No bucket presigner (local volume storage): the client falls back to the
    // multipart route, which still works for small files.
    return jsonError(
      503,
      "direct_upload_unavailable",
      "Direct upload is not configured; upload the file in one request.",
    );
  }

  return Response.json(
    {
      storageKey,
      mimeType,
      uploadUrl: upload.url,
      uploadMethod: upload.method,
      uploadHeaders: upload.headers,
      expiresIn: upload.expiresIn,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
