import { jsonError, llmErrorProviderResponse } from "@/lib/api/respond";
import { LlmError } from "@/lib/ai/llm";
import { synthesizeSpeech, TtsError } from "@/lib/ai/tts";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import { resolveForOutboundCall } from "@/lib/providers/config";
import { RoomError, runOpeningTurn } from "@/lib/interview/room";

/**
 * POST /api/v1/interviews/invitations/[token]/opening
 *
 * Generates the interviewer's opening greeting + first question for a
 * token-scoped room. The invitation link is the only capability. Idempotent:
 * once a primary question exists, the stored transcript is returned.
 */
export async function POST(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/opening">,
): Promise<Response> {
  try {
    const { token } = await ctx.params;
    return Response.json(
      await runOpeningTurn(token, {
        deferTts: true,
        tts: {
          resolveRoute: async (userId: string): Promise<ProviderRoute | null> => {
            try {
              // Composed opening speech resolves mode-agnostically (see the
              // rule in config.ts/room.ts): realtime rows need not carry tts.
              // The selected runtime decides the pipeline, but the composed
              // voice must come from a validated row -- never an unvalidated
              // one, and never a silent substitution.
              const resolved = await resolveForOutboundCall(userId, "tts", {
                ignoreActiveMode: true,
                requireValidated: true,
              });
              return {
                providerName: resolved.providerName,
                providerType: resolved.providerType,
                baseUrl: resolved.baseUrl,
                modelId: resolved.modelId,
                apiKey: resolved.apiKey,
                voiceId: resolved.voiceId,
              };
            } catch {
              return null;
            }
          },
          synthesize: synthesizeSpeech,
        },
      }),
    );
  } catch (error) {
    if (error instanceof RoomError) {
      const status =
        error.code === "invitation_not_found"
          ? 404
          : error.code === "invalid_state" || error.code === "tts_unavailable"
            ? 409
            : error.code === "turn_pending"
              ? 429
              : 400;
      return jsonError(status, error.code, error.message);
    }
    if (error instanceof TtsError) {
      return jsonError(409, "tts_unavailable", error.message);
    }
    if (error instanceof LlmError) {
      return llmErrorProviderResponse(error);
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
}
