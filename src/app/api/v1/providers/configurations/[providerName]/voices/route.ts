import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import {
  findOwnedConfigRow,
  resolveForOutboundCall,
} from "@/lib/providers/config";
import {
  isVoiceLanguage,
  listProviderVoices,
  VoiceListError,
  type VoiceListResult,
} from "@/lib/providers/voice-catalog";

/**
 * GET /api/v1/providers/configurations/[providerName]/voices?configId=<id>
 * (FR-PROVIDER-004). Lists selectable TTS voices with the row's stored key,
 * which is decrypted only by resolveForOutboundCall() and used for this one
 * outbound call. The response is credential-free: ids, labels, source and an
 * optional note only (ADR-0005, NFR-SEC-008).
 */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/v1/providers/configurations/[providerName]/voices">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { providerName } = await ctx.params;
    const params = new URL(request.url).searchParams;
    const configId = params.get("configId") ?? undefined;
    // The editor may preview voices for a model it has not saved yet (only
    // the OpenAI catalogue is model-dependent); the stored model is the default.
    const modelIdOverride = params.get("modelId") ?? undefined;
    // Fish default voices are language-scoped (en/zh/ms); validate at the
    // boundary so an arbitrary code can never reach the provider URL.
    const languageParam = params.get("language");
    if (languageParam !== null && !isVoiceLanguage(languageParam)) {
      return jsonError(400, "invalid_input", "Unsupported voice language.");
    }
    // Pin the read to the caller's own row before any credential is resolved.
    const owned = await findOwnedConfigRow(account.account.userId, providerName, configId);
    if (!owned) {
      return jsonError(404, "not_found", "Provider configuration not found.");
    }
    const route = await resolveForOutboundCall(account.account.userId, "tts");
    // Never list another provider's voices against a row that is not active.
    if (route.providerName !== providerName) {
      return jsonError(
        400,
        "invalid_input",
        "Make this TTS configuration active before choosing a voice.",
      );
    }
    const result: VoiceListResult = await listProviderVoices({
      providerType: route.providerType,
      providerName: route.providerName,
      baseUrl: route.baseUrl,
      modelId: modelIdOverride?.trim() || route.modelId,
      apiKey: route.apiKey,
      language: languageParam ?? "en",
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof VoiceListError) {
      return jsonError(502, error.code, error.message);
    }
    return errorResponse(error);
  }
}
