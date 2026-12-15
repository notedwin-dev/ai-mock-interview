import { ProfileError } from "@/lib/profile/service";
import { ResumeFileError } from "@/lib/profile/resume-file";
import { AccountDeletionError } from "@/lib/account/service";
import { InterviewError } from "@/lib/interview/service";
import { RecordingError } from "@/lib/interview/recording-policy";
import { ProviderConfigError } from "@/lib/providers/config";
import { LlmError } from "@/lib/ai/llm";
import { z } from "zod";

/**
 * Shared /api/v1 response helpers: typed errors become JSON with stable
 * status codes; unexpected failures collapse to a generic 500 that never
 * echoes internals (NFR-SEC-008).
 */

export function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

/**
 * Maps an LlmError to a 502 with a safe, fixed message (shared by the
 * agent-led and token-scoped interview routes). Provider error text is never
 * forwarded: it can contain request URLs, headers or credential fragments
 * (NFR-SEC-008).
 */
export function llmErrorProviderResponse(error: LlmError): Response {
  if (error.code === "invalid_output") {
    return jsonError(
      502,
      "provider_invalid_output",
      "The AI provider returned a response that could not be used. Try again, and if it repeats check the model in AI configuration.",
    );
  }
  if (error.code === "unsupported") {
    return jsonError(
      502,
      "provider_failed",
      "This AI provider does not support this request. Choose a supported model in AI configuration.",
    );
  }
  return jsonError(
    502,
    "provider_failed",
    "The AI provider did not answer just now. Try again in a moment.",
  );
}

/** Thrown by parseJsonBody for a malformed JSON request body (400, not 500). */
export class InvalidJsonBodyError extends Error {
  constructor() {
    super("The request body is not valid JSON.");
    this.name = "InvalidJsonBodyError";
  }
}

/** Parses a JSON body at the route boundary so bad input never reaches 500. */
export async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new InvalidJsonBodyError();
  }
}

/**
 * Maps a ProviderConfigError to its stable /api/v1 envelope. `not_found` means
 * the requested capability has no usable configuration, which is a setup
 * problem the caller must fix, not a server fault (NFR-SEC-008).
 */
export function providerConfigErrorResponse(error: ProviderConfigError): Response {
  const status =
    error.code === "not_found"
      ? 404
      : error.code === "config_exists" || error.code === "config_ambiguous" ||
        error.code === "config_conflict" || error.code === "probe_failed"
        ? 409
        : 400; // missing_credential / invalid_base_url / capability_not_supported / unknown_preset / reserved_preset_name / invalid_input
  return jsonError(status, error.code, error.message);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof InvalidJsonBodyError) {
    return jsonError(400, "invalid_input", error.message);
  }
  if (error instanceof ResumeFileError) {
    return jsonError(
      error.code === "file_too_large" ? 413 : 415,
      error.code,
      error.message,
    );
  }
  if (error instanceof ProfileError) {
    const status =
      error.code === "invalid_input" ? 400 : error.code === "profile_required" ? 409 : 404;
    return jsonError(status, error.code, error.message);
  }
  if (error instanceof AccountDeletionError) {
    return jsonError(error.code === "not_found" ? 404 : 409, error.code, error.message);
  }
  if (error instanceof InterviewError) {
    const status =
      error.code === "invalid_input"
        ? 400
        : error.code === "not_found"
          ? 404
          : 409; // invalid_state / provider_route_missing are conflict-shaped
    return jsonError(status, error.code, error.message);
  }
  if (error instanceof RecordingError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "file_too_large"
          ? 413
          : error.code === "unsupported_type"
            ? 415
            : 400;
    return jsonError(status, error.code, error.message);
  }
  if (error instanceof ProviderConfigError) {
    return providerConfigErrorResponse(error);
  }
  if (error instanceof z.ZodError) {
    return jsonError(400, "invalid_input", "The request body is invalid.");
  }
  return jsonError(500, "internal_error", "Something went wrong. Try again later.");
}
