import type { Capability } from "./registry";
import {
  AIMIS_ELEVENLABS_REALTIME_MODEL_ID,
  AIMIS_REALTIME_MODEL_ID,
  AIMIS_REALTIME_ROOM_PROVIDERS,
} from "@/lib/utils/constants";

/**
 * Admin-fixed realtime models: in Pre-configured mode the candidate supplies
 * only a credential — model IDs are fixed by the administrator and never
 * user-editable. IDs below are from official provider
 * docs; unsupported/free-tier-excluded options are shown as unavailable
 * rather than invented.
 *
 * The Google entry is the model the LiveKit agent actually runs
 * (`AIMIS_REALTIME_MODEL_ID`); sourcing it from the shared constant keeps the
 * deployed worker and this catalogue from drifting apart.
 *
 * The ElevenLabs entry is the fixed model ID the token minter mints client
 * secrets with (`AIMIS_ELEVENLABS_REALTIME_MODEL_ID`, shared constants);
 * sourcing it from the shared constant keeps the catalogue and the wire from
 * drifting apart.
 */
export interface RealtimeProviderSpec {
  providerName: string;
  title: string;
  monogram: string;
  /** Fixed exact model_id, or null when no verified free-tier option exists. */
  modelId: string | null;
  note: string;
}

export const REALTIME_PROVIDERS: readonly RealtimeProviderSpec[] = [
  {
    providerName: "google",
    title: "Gemini Realtime",
    monogram: "G",
    modelId: AIMIS_REALTIME_MODEL_ID,
    note: "Free tier — no billing required.",
  },
  {
    providerName: "openai",
    title: "GPT Realtime",
    monogram: "OA",
    modelId: "gpt-live-1.1",
    note: "Requires a paid OpenAI account. Alternative: gpt-live-1.",
  },
  {
    providerName: "elevenlabs",
    title: "ElevenLabs Realtime",
    monogram: "EL",
    modelId: AIMIS_ELEVENLABS_REALTIME_MODEL_ID,
    note: "OpenAI-compatible Realtime wire (unofficial compatibility layer); ElevenLabs' own agent brain still drives the conversation. Free tier — 2.5 hours of realtime; uses a premade voice.",
  },
  // Fish Live 3 has no Node LiveKit realtime adapter. The official
  // `livekit-plugins-fishaudio` is a Python STT+TTS cascade, and Fish's hosted
  // Agent Platform joins its own LiveKit room instead of running this worker.
  // A cascade here would also need a Node LLM adapter for the user's configured
  // chat provider (only the Google plugin is installed), so Fish fails closed.
  {
    providerName: "fish-audio",
    title: "FishAudio Realtime",
    monogram: "FA",
    modelId: null,
    note: "Not available as a LiveKit realtime model. Fish's official LiveKit plugin is a Python STT+TTS cascade, not Live 3 full duplex.",
  },
];

export function realtimeModelFor(providerName: string): string | null {
  return REALTIME_PROVIDERS.find((spec) => spec.providerName === providerName)?.modelId ?? null;
}

/**
 * Room-capability gate. Only providers with a working adapter in our Node
 * LiveKit worker may launch a room. Fish Audio is absent on purpose: its
 * LiveKit support is a Python STT+TTS cascade, not a realtime model, so a Fish
 * row must fail closed here rather than silently borrow Gemini.
 *
 * Custom rows are dispatched by their canonical host, matching the runtime and
 * probe wire selectors. A custom row on an unknown host is not admitted.
 */
export function realtimeRoomProviderFor(
  providerName: string,
  baseUrl?: string | null,
): string | null {
  const name = providerName.toLowerCase();
  if ((AIMIS_REALTIME_ROOM_PROVIDERS as readonly string[]).includes(name)) return name;
  if (!baseUrl) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host === "generativelanguage.googleapis.com") return "google";
  if (host === "api.openai.com") return "openai";
  if (host === "api.elevenlabs.io") return "elevenlabs";
  return null;
}

export function isRealtimeRoomProvider(providerName: string, baseUrl?: string | null): boolean {
  return realtimeRoomProviderFor(providerName, baseUrl) !== null;
}

/** User-facing reason for a realtime row that cannot launch a room. */
export function realtimeRoomUnavailableReason(providerName: string): string | null {
  if (isRealtimeRoomProvider(providerName)) return null;
  if (providerName === "fish-audio") {
    return "Fish Audio Live 3 is not available as a LiveKit realtime model. Its LiveKit plugin is a Python STT+TTS cascade, which this worker does not run.";
  }
  return "This realtime provider is not supported by the LiveKit worker.";
}

/** Forces the admin model for realtime rows; all other capabilities are untouched. */
export function applyRealtimeModelRules(
  capabilities: Partial<Record<Capability, { modelId: string }>>,
  providerName: string,
): Partial<Record<Capability, { modelId: string }>> {
  if (!capabilities.realtime) return capabilities;
  const fixed = realtimeModelFor(providerName);
  if (!fixed) {
    throw new Error("This realtime provider is not available.");
  }
  return { ...capabilities, realtime: { modelId: fixed } };
}
