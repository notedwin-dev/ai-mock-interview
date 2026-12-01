import { GOOGLE_TTS_MODEL_IDS } from "./registry";

/**
 * Shared native-Google wire selector (PR #14 review). The probe, the runtime
 * TTS adapter and voice discovery must agree on which rows speak Gemini's
 * native wire:
 *
 * - a `google` PRESET (its Base URL comes from the registry), or
 * - a CUSTOM row whose Base URL points at Google's canonical host, whatever
 *   the row is named.
 *
 * Before the fix the probe accepted both but the runtime TTS adapter and the
 * voice picker required `providerType === "preset"`, so a custom canonical-
 * host row was validated on `/v1beta/interactions` and then synthesised on
 * `/audio/speech` — two different wires for the same saved configuration.
 * `usesGoogleTtsWire` additionally requires an APPROVED Gemini TTS model; the
 * fail-closed model gate (FR-PROVIDER-006) stays in all three callers.
 */
export const GOOGLE_API_HOST = "generativelanguage.googleapis.com";

export interface GoogleWireTarget {
  providerType: string;
  providerName: string;
  baseUrl?: string | null;
  /** Required by the TTS selector; absent when only wire identity is needed. */
  modelId?: string;
}

function hostOf(baseUrl: string | null | undefined): string {
  try {
    return new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Wire identity only (no model gate) — use for every Google capability. */
export function isGoogleWireTarget(target: GoogleWireTarget): boolean {
  return (
    (target.providerType === "preset" && target.providerName.toLowerCase() === "google") ||
    (target.providerType === "custom" && hostOf(target.baseUrl) === GOOGLE_API_HOST)
  );
}

/** The native Gemini TTS wire, including the approved-model fail-closed gate. */
export function usesGoogleTtsWire(target: GoogleWireTarget): boolean {
  return (
    isGoogleWireTarget(target) &&
    typeof target.modelId === "string" &&
    GOOGLE_TTS_MODEL_IDS.has(target.modelId)
  );
}
