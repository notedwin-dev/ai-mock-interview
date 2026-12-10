import { errorResponse, jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import {
  RECORDING_CONSENT_VERSION,
  RECORDING_MAX_BYTES,
  RECORDING_RETENTION_HOURS,
  normalizeRecordingMimeType,
} from "@/lib/interview/recording-policy";
import { readOwnRecording, saveRecording } from "@/lib/interview/recordings";
import { findOwnRecordingKey } from "@/lib/interview/recordings";
import { presignRecordingDownload } from "@/lib/storage/presign";

const MILLISECONDS_PER_HOUR = 60 * 60 * 1000;
/** A recording started moments ago may carry a client clock a little ahead. */
const CONSENT_CLOCK_SKEW_MS = 5 * 60 * 1000;

function parseConsentedAt(value: FormDataEntryValue | null): Date | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  const now = Date.now();
  if (parsed.getTime() > now + CONSENT_CLOCK_SKEW_MS) return null;
  if (parsed.getTime() < now - RECORDING_RETENTION_HOURS * MILLISECONDS_PER_HOUR) {
    return null;
  }
  return parsed;
}

function normalizeFormMimeType(
  file: File,
  declared: FormDataEntryValue | null,
): string | null {
  const fromFile = normalizeRecordingMimeType(file.type);
  if (fromFile) return fromFile;
  return typeof declared === "string"
    ? normalizeRecordingMimeType(declared)
    : null;
}

/**
 * POST /api/v1/interviews/[sessionId]/recording — the candidate's own camera
 * recording, uploaded after the interview. The bytes never reach an AI
 * provider and the row is swept after 24 hours.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/recording">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) {
    return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  }

  const { sessionId } = await ctx.params;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(
      400,
      "invalid_input",
      "The request body must be multipart form data.",
    );
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return jsonError(400, "invalid_input", "Attach a non-empty video file.");
  }
  if (file.size > RECORDING_MAX_BYTES) {
    return jsonError(
      413,
      "file_too_large",
      "The recording is larger than the upload limit.",
    );
  }

  const mimeType = normalizeFormMimeType(file, form.get("mimeType"));
  if (!mimeType) {
    return jsonError(
      415,
      "unsupported_type",
      "Only WebM and MP4 video recordings are accepted.",
    );
  }

  const consentVersion = form.get("consentVersion");
  if (
    typeof consentVersion !== "string" ||
    consentVersion !== RECORDING_CONSENT_VERSION
  ) {
    return jsonError(
      400,
      "invalid_input",
      "The recording consent is missing or out of date.",
    );
  }

  const consentedAt = parseConsentedAt(form.get("consentedAt"));
  if (!consentedAt) {
    return jsonError(
      400,
      "invalid_input",
      "The recording consent timestamp is missing or invalid.",
    );
  }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const saved = await saveRecording(account.account.userId, sessionId, {
      bytes,
      mimeType,
      consentedAt,
      consentVersion,
    });
    return Response.json(
      { recordingId: saved.recordingId },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * GET /api/v1/interviews/[sessionId]/recording — streams the owner's newest
 * recording. Owner scoping is enforced in the service; no other account, and
 * no recruiter, can read it.
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/recording">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) {
    return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  }

  try {
    const { sessionId } = await ctx.params;
    const own = await findOwnRecordingKey(account.account.userId, sessionId);
    if (!own) {
      return jsonError(404, "not_found", "No recording is available.");
    }
    const extension = own.mimeType === "video/mp4" ? "mp4" : "webm";
    const fileName = `aimis-recording-${sessionId}.${extension}`;
    const signed = await presignRecordingDownload(own.storageKey, fileName);
    if (signed) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: signed,
          "Cache-Control": "no-store",
        },
      });
    }
    const recording = await readOwnRecording(account.account.userId, sessionId);
    if (!recording) {
      return jsonError(404, "not_found", "No recording is available.");
    }
    return new Response(new Uint8Array(recording.bytes), {
      status: 200,
      headers: {
        "Content-Type": recording.mimeType,
        "Content-Length": String(recording.bytes.byteLength),
        "Content-Disposition": `inline; filename="aimis-recording-${sessionId}.${extension}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
