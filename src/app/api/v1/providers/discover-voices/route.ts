import { z } from "zod";
import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError, parseJsonBody } from "@/lib/api/respond";
import { validateProviderTarget } from "@/lib/providers/config";
import {
  listProviderVoices,
  VOICE_LANGUAGES,
  VoiceListError,
  type VoiceListResult,
} from "@/lib/providers/voice-catalog";

/**
 * POST /api/v1/providers/discover-voices — the pre-create counterpart of the
 * stored-row voices endpoint. The add form has no configuration row yet, so
 * the key is used once for this outbound list call and is never persisted,
 * cached or logged (ADR-0005). Target validation is shared with configuration
 * creation, so a custom Base URL cannot bypass the SSRF rules.
 */
const bodySchema = z
  .object({
    providerType: z.enum(["preset", "custom"]),
    providerName: z.string().trim().min(1).max(120),
    baseUrl: z.string().trim().max(2048).optional(),
    apiKey: z.string().trim().min(1).max(4096),
    modelId: z.string().trim().min(1).max(200),
    language: z.enum(VOICE_LANGUAGES).optional(),
  })
  .strict();

export async function POST(request: Request): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const body = bodySchema.parse(await parseJsonBody(request));
    const { normalizedBaseUrl } = validateProviderTarget(body);
    const result: VoiceListResult = await listProviderVoices({
      providerType: body.providerType,
      providerName: body.providerName,
      baseUrl: normalizedBaseUrl,
      modelId: body.modelId,
      apiKey: body.apiKey,
      language: body.language ?? "en",
    });
    return Response.json(result);
  } catch (error) {
    if (error instanceof VoiceListError) {
      return jsonError(502, error.code, error.message);
    }
    return errorResponse(error);
  }
}
