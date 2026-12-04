import { z } from "zod";
import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import {
  capabilitiesJsonSchema,
  findOwnedConfigRow,
  resolveForOutboundCall,
  type ProviderType,
} from "@/lib/providers/config";
import { decryptApiKey } from "@/lib/providers/encryption";
import { getPresetAdapter } from "@/lib/providers/registry";
import { evaluateBaseUrl } from "@/lib/providers/ssrf";
import {
  isVoiceLanguage,
  listProviderVoices,
  VoiceListError,
  type VoiceListResult,
} from "@/lib/providers/voice-catalog";

const modelIdSchema = z.string().trim().min(1).max(200);

/** The resolved row whose base URL, model and credential one call uses. */
type VoiceTarget = {
  providerType: ProviderType;
  providerName: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
};

/**
 * GET /api/v1/providers/configurations/[providerName]/voices?configId=<id>
 * (FR-PROVIDER-004). Lists selectable TTS voices with the row's stored key,
 * decrypted for this one outbound call. An explicit configId pins the row, so a
 * valid but inactive or unvalidated Fish configuration can still populate its
 * voice picker. Without configId the row is the same enabled/active TTS route
 * resolveForOutboundCall would use; it is never an arbitrary first row. The
 * response is credential-free: ids, labels, source and an optional note only
 * (ADR-0005, NFR-SEC-008).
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
    // The editor may preview voices for a model it has not saved yet; the
    // stored TTS model is the default.
    const modelIdParam = params.get("modelId");
    let modelIdOverride: string | undefined;
    if (modelIdParam !== null) {
      const parsedModel = modelIdSchema.safeParse(modelIdParam);
      if (!parsedModel.success) {
        return jsonError(400, "invalid_input", "The model id is invalid.");
      }
      modelIdOverride = parsedModel.data;
    }
    // Fish default voices are language-scoped (en/zh/ms); validate at the
    // boundary so an arbitrary code can never reach the provider URL.
    const languageParam = params.get("language");
    if (languageParam !== null && !isVoiceLanguage(languageParam)) {
      return jsonError(400, "invalid_input", "Unsupported voice language.");
    }

    let target: VoiceTarget;
    if (configId === undefined) {
      // An omitted configId must not fall through findOwnedConfigRow's
      // unordered findFirst: that can select a disabled row which is not the
      // active synthesis route. Resolve the exact enabled row the outbound TTS
      // call would use, then keep the path scoped to this provider name.
      const route = await resolveForOutboundCall(account.account.userId, "tts");
      if (route.providerName !== providerName) {
        return jsonError(404, "not_found", "Provider configuration not found.");
      }
      // resolveForOutboundCall trusts the stored custom URL; re-run the SSRF
      // decision at this boundary so a tampered row still fails closed.
      let baseUrl = route.baseUrl;
      if (route.providerType === "custom") {
        const decision = evaluateBaseUrl(baseUrl);
        if (!decision.ok) {
          return jsonError(400, "invalid_base_url", `Base URL rejected (${decision.reason}).`);
        }
        baseUrl = decision.normalizedUrl;
      }
      target = {
        providerType: route.providerType,
        providerName: route.providerName,
        baseUrl,
        modelId: route.modelId,
        apiKey: route.apiKey,
      };
    } else {
      // Pin the read to the caller's own row before any credential is resolved.
      const owned = await findOwnedConfigRow(account.account.userId, providerName, configId);
      if (!owned) {
        return jsonError(404, "not_found", "Provider configuration not found.");
      }
      const capabilities = capabilitiesJsonSchema.parse(owned.capabilitiesJson);
      if (!capabilities.tts) {
        return jsonError(
          400,
          "capability_not_supported",
          "This configuration does not serve the TTS capability.",
        );
      }

      const providerType = owned.providerType as ProviderType;
      let baseUrl: string;
      if (providerType === "preset") {
        const preset = getPresetAdapter(owned.providerName);
        if (!preset) {
          return jsonError(
            400,
            "unknown_preset",
            `Preset "${owned.providerName}" is no longer registered.`,
          );
        }
        baseUrl = preset.defaultBaseUrl;
      } else {
        if (!owned.baseUrl) {
          return jsonError(400, "invalid_base_url", "The custom configuration has no Base URL.");
        }
        const decision = evaluateBaseUrl(owned.baseUrl);
        if (!decision.ok) {
          return jsonError(400, "invalid_base_url", `Base URL rejected (${decision.reason}).`);
        }
        baseUrl = decision.normalizedUrl;
      }

      const envelopeBytes = owned.encryptedApiKey;
      if (!envelopeBytes || !owned.encryptionKeyVersion) {
        return jsonError(400, "missing_credential", "The configuration has no stored credential.");
      }
      const apiKey = decryptApiKey(new TextDecoder().decode(envelopeBytes));

      target = {
        providerType,
        providerName: owned.providerName,
        baseUrl,
        modelId: capabilities.tts.modelId,
        apiKey,
      };
    }

    const result: VoiceListResult = await listProviderVoices({
      providerType: target.providerType,
      providerName: target.providerName,
      baseUrl: target.baseUrl,
      modelId: modelIdOverride ?? target.modelId,
      apiKey: target.apiKey,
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
