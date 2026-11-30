import { jsonError } from "@/lib/api/respond";
import { isLiveTranscribeRoute } from "@/lib/ai/live-transcribe";
import { requireApiAccount } from "@/lib/auth/guard";
import { assertComposedOwner, GenerationError } from "@/lib/interview/generation";
import { resolveForOutboundCall } from "@/lib/providers/config";

/**
 * GET .../composed-generation/[id]/asr/config — tells the composed room which
 * ASR path to use. "stream" means the configured provider is the Google live
 * transcription bridge; every other configured provider uses the batch route.
 * No credential or base URL leaves the server.
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/asr/config">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;
  try {
    await assertComposedOwner(userId, id);
    let resolved;
    try {
      resolved = await resolveForOutboundCall(userId, "asr");
    } catch {
      return jsonError(
        409,
        "voice_not_configured",
        "Speech recognition is not configured for this interview. Set up speech recognition (ASR) in AI configuration before using the microphone; you can still type your answer.",
      );
    }
    return Response.json({
      mode: isLiveTranscribeRoute(resolved) ? "stream" : "batch",
      providerName: resolved.providerName,
    });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
}
