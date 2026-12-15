import { z } from "zod";
import { InvalidJsonBodyError, jsonError, parseJsonBody } from "@/lib/api/respond";
import { synthesizeSpeech, TtsError } from "@/lib/ai/tts";
import { requireApiAccount } from "@/lib/auth/guard";
import { assertComposedOwner, GenerationError } from "@/lib/interview/generation";
import { TTS_SETUP_REQUIRED } from "@/lib/interview/labels";
import { resolveForOutboundCall } from "@/lib/providers/config";

const bodySchema = z
  .object({ text: z.string().trim().min(1).max(2000) })
  .strict();

/**
 * POST .../composed-generation/[id]/tts — synthesise one planner turn with the
 * caller's configured TTS provider. The key is resolved only here, immediately
 * before the outbound call, and never reaches the browser.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/tts">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;
  try {
    await assertComposedOwner(userId, id);
    const body = bodySchema.parse(await parseJsonBody(request));
    let resolved;
    try {
      resolved = await resolveForOutboundCall(userId, "tts");
    } catch {
      return jsonError(409, "voice_not_configured", TTS_SETUP_REQUIRED);
    }
    const audio = await synthesizeSpeech(
      {
        providerName: resolved.providerName,
        providerType: resolved.providerType,
        baseUrl: resolved.baseUrl,
        modelId: resolved.modelId,
        apiKey: resolved.apiKey,
        voiceId: resolved.voiceId,
      },
      body.text,
    );
    // ArrayBuffer-backed copy: Response does not accept a shared-buffer view.
    // Serve the format the provider actually returned (Gemini is WAV); never
    // relabel it as MP3 or silently transcode.
    const bytes = new Uint8Array(audio.bytes.length);
    bytes.set(audio.bytes);
    return new Response(bytes, {
      headers: { "content-type": audio.mimeType, "cache-control": "no-store" },
    });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    if (error instanceof InvalidJsonBodyError) {
      return jsonError(400, "invalid_input", error.message);
    }
    if (error instanceof z.ZodError) {
      return jsonError(400, "invalid_input", "A short interviewer message is required.");
    }
    if (error instanceof TtsError) {
      // Provider text can contain URLs or credential fragments; use fixed copy.
      return error.code === "unsupported_provider"
        ? jsonError(422, "voice_unsupported", "The configured voice provider has no supported wire.")
        : jsonError(502, "provider_failed", "The voice provider did not answer just now. Try again in a moment.");
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
}
