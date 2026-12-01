import { z } from "zod";
import { InvalidJsonBodyError, jsonError, parseJsonBody } from "@/lib/api/respond";
import { AsrError, transcribeAudio } from "@/lib/ai/asr";
import { requireApiAccount } from "@/lib/auth/guard";
import { assertComposedOwner, GenerationError } from "@/lib/interview/generation";
import { resolveForOutboundCall } from "@/lib/providers/config";

const bodySchema = z
  .object({
    audioBase64: z.string().min(1).max(14_000_000), // ~10 MB of audio
    mimeType: z.enum(["audio/webm", "audio/wav", "audio/mp3", "audio/mpeg", "audio/ogg", "audio/mp4"]),
  })
  .strict();

/**
 * POST .../composed-generation/[id]/asr/batch — voice input for the composed
 * planner when the configured ASR provider has no live streaming wire. The
 * recognised text is the only thing returned; audio is never persisted.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/asr/batch">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;
  try {
    await assertComposedOwner(userId, id);
    const body = bodySchema.parse(await parseJsonBody(request));
    const bytes = Buffer.from(body.audioBase64, "base64");
    if (bytes.length === 0) {
      return jsonError(400, "invalid_input", "The audio recording is empty.");
    }
    let resolved;
    try {
      resolved = await resolveForOutboundCall(userId, "asr");
    } catch {
      return jsonError(
        409,
        "voice_not_configured",
        "Voice input needs an enabled speech-recognition provider.",
      );
    }
    const text = await transcribeAudio(
      {
        providerName: resolved.providerName,
        providerType: resolved.providerType,
        baseUrl: resolved.baseUrl,
        modelId: resolved.modelId,
        apiKey: resolved.apiKey,
      },
      new Uint8Array(bytes),
      body.mimeType,
    );
    return Response.json({ text });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    if (error instanceof InvalidJsonBodyError) {
      return jsonError(400, "invalid_input", error.message);
    }
    if (error instanceof z.ZodError) {
      return jsonError(400, "invalid_input", "A valid audio recording is required.");
    }
    if (error instanceof AsrError) {
      if (error.code === "unsupported") {
        return jsonError(
          422,
          "voice_unsupported",
          "This speech-recognition provider has no voice streaming path. Type your answer instead.",
        );
      }
      return jsonError(
        error.code === "empty_transcript" ? 422 : 502,
        error.code === "empty_transcript" ? "no_speech" : "provider_failed",
        error.code === "empty_transcript"
          ? error.message
          : "The configured speech provider could not transcribe this recording.",
      );
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
}
