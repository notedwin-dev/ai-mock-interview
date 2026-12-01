import type { Capability, ModelSuggestion } from "./registry";

/**
 * Capability scoping for discovered model lists (FR-PROVIDER-009, ADR-029).
 *
 * A provider's `GET /models` endpoint answers with every model the credential
 * can see. It does not publish which of those models serve ASR, LLM, TTS or
 * scorer. The curated, server-maintained capability catalogue is therefore the
 * authority for what may appear in a capability's picker: intersect discovered
 * IDs with it, and fail closed to the catalogue when nothing matches.
 */
export interface ScopedModelList {
  models: string[];
  /** Where the offered IDs came from. */
  source: "discovery" | "catalogue";
  note?: string;
}

export function scopeModelsToCapability(
  discovered: readonly string[],
  capabilityCatalogue: readonly ModelSuggestion[],
  capability: Capability,
  providerType: "preset" | "custom",
): ScopedModelList {
  const catalogueIds = capabilityCatalogue.map((suggestion) => suggestion.modelId);

  // A custom OpenAI-compatible endpoint has no curated catalogue, so its list
  // cannot be classified here. The capability probe is the gate before a
  // chosen exact ID can be enabled (ADR-029) — do not invent a classification.
  if (providerType === "custom") {
    return {
      models: [...new Set(discovered)],
      source: "discovery",
      note: "This endpoint does not publish capability metadata. The capability test must pass before the chosen model is enabled.",
    };
  }

  if (catalogueIds.length === 0) {
    return {
      models: [],
      source: "catalogue",
      note: `No approved model is registered for ${capability}. Enter an exact model ID from your provider console; the capability test will validate it.`,
    };
  }

  const registered = new Set(catalogueIds);
  const scoped = [...new Set(discovered.filter((id) => registered.has(id)))];
  if (scoped.length > 0) return { models: scoped, source: "discovery" };

  // The curated catalogue is the normal answer for providers whose list
  // endpoint does not expose capability-specific models (e.g. ElevenLabs ASR).
  // No warning is needed — this is expected, not a failure.
  return { models: catalogueIds, source: "catalogue" };
}
