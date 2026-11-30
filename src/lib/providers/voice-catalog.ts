import { X_GOOG_API_KEY_HEADER, XI_API_KEY_HEADER } from "@/lib/utils/constants";
import { usesGoogleTtsWire } from "./google-tts";
import { withDeadline } from "@/lib/utils/deadline";

/**
 * TTS voice catalogue (FR-PROVIDER-004). Presets with a documented list wire
 * are queried with the caller's stored key; providers without one (OpenAI)
 * offer a fixed, model-filtered catalogue. Everything here is server-side:
 * the credential is used only for this outbound list call and is never
 * returned, logged or echoed in an error (ADR-0005, NFR-SEC-008).
 *
 * Wires (verified against official docs, 2026-11-30):
 * - Fish Audio: GET https://api.fish.audio/model/default-voices?language=en,
 *   `Authorization: Bearer <key>`; response is a BARE ARRAY of official
 *   default voice models (`{_id,title,type,state,languages,...}`). This
 *   endpoint IS the official/default catalogue filter — community voices are
 *   not returned. `language` selects the Malaysian-relevant sets `en` (7
 *   English defaults), `zh` (Chinese defaults) or `ms` (Malay defaults); the
 *   parameter name is `language`, not `lang` (verified live). Those entries
 *   legitimately carry `licensed:false`, so it must NOT be used to exclude
 *   them; the old `/model?licensed=true` filter is retired.
 * - ElevenLabs: GET https://api.elevenlabs.io/v2/voices?page_size=100,
 *   `xi-api-key`; response `{voices:[{voice_id,name,category}], has_more,
 *   next_page_token}`. Only `category === "premade"` is offered: the approved
 *   free tier cannot use Voice Library voices through the API.
 * - Google: GET https://generativelanguage.googleapis.com/v1beta/voices?
 *   page_size=100, `x-goog-api-key`; response `{voices:[{id,display_name,
 *   type}], next_page_token}`; continuation uses `page_token`. The shared
 *   `usesGoogleTtsWire` selector (preset OR canonical custom host AND an
 *   approved Gemini TTS model) keeps these IDs usable by the synthesis path.
 * - OpenAI: no list endpoint — the documented voice names are a fixed
 *   catalogue, filtered by the selected model so an invalid combination
 *   (`tts-1`/`tts-1-hd` with a newer voice) can never be offered.
 *
 * Pagination is bounded (max 5 pages) so a hostile/looping token cannot turn
 * one UI click into an unbounded request chain.
 */

/** Malaysian-relevant Fish default-voice languages (owner decision: no `ja`). */
export const VOICE_LANGUAGES = ["en", "zh", "ms"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

export function isVoiceLanguage(value: unknown): value is VoiceLanguage {
  return typeof value === "string" && (VOICE_LANGUAGES as readonly string[]).includes(value);
}

export interface VoiceOption {
  /** Exact provider voice id (never a display name). */
  id: string;
  label: string;
}

export interface VoiceListResult {
  voices: VoiceOption[];
  source: "provider" | "catalogue";
  note?: string;
}

export interface VoiceListTarget {
  providerType: "preset" | "custom";
  providerName: string;
  modelId: string;
  apiKey: string;
  /** Custom rows carry a Base URL; presets always use the documented host. */
  baseUrl?: string | null;
  /** Fish default-voice language; other providers ignore it. */
  language?: VoiceLanguage;
}

export interface VoiceListDeps {
  fetchImpl?: typeof fetch;
  /** Test seam for the page bound; production always uses 5. */
  maxPages?: number;
}

export type VoiceListErrorCode = "voice_list_failed" | "voice_list_unsupported";

export class VoiceListError extends Error {
  readonly code: VoiceListErrorCode;

  constructor(code: VoiceListErrorCode = "voice_list_failed") {
    // Fixed copy only: provider bodies may contain credentials or URLs.
    super(
      code === "voice_list_unsupported"
        ? "This provider does not expose a voice list or an approved voice catalogue."
        : "The provider's voice list could not be loaded. Check the configuration and try again.",
    );
    this.name = "VoiceListError";
    this.code = code;
  }
}

const FISH_VOICES_URL = "https://api.fish.audio/model/default-voices";
const ELEVENLABS_VOICES_URL = "https://api.elevenlabs.io/v2/voices?page_size=100";
const GOOGLE_VOICES_URL =
  "https://generativelanguage.googleapis.com/v1beta/voices?page_size=100";
const MAX_PAGES = 5;
const CATALOGUE_NOTE =
  "This provider exposes no voice list — these are the documented voices for the selected model.";

/** All documented OpenAI speech voices, and the subset the legacy models accept. */
const OPENAI_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
] as const;
const OPENAI_LEGACY_MODELS: ReadonlySet<string> = new Set(["tts-1", "tts-1-hd"]);
const OPENAI_LEGACY_VOICES: ReadonlySet<string> = new Set([
  "alloy", "ash", "coral", "echo", "fable", "onyx", "nova", "sage", "shimmer",
]);

/** Exported so the runtime can reject a stale invalid voice/model pair. */
export function openAiVoicesForModel(modelId: string): VoiceOption[] {
  const allowed = OPENAI_LEGACY_MODELS.has(modelId) ? OPENAI_LEGACY_VOICES : null;
  return OPENAI_VOICES.filter((voice) => !allowed || allowed.has(voice)).map((voice) => ({
    id: voice,
    label: voice,
  }));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hostOf(baseUrl: string | null | undefined): string {
  try {
    return new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Native-wire selectors match the runtime adapters (name OR canonical host). */
function usesFishWire(target: VoiceListTarget): boolean {
  const host = hostOf(target.baseUrl);
  return (
    target.providerName === "fish-audio" ||
    host === "fish.audio" ||
    host.endsWith(".fish.audio")
  );
}

function usesElevenLabsWire(target: VoiceListTarget): boolean {
  const host = hostOf(target.baseUrl);
  return (
    target.providerName.toLowerCase() === "elevenlabs" || host === "api.elevenlabs.io"
  );
}

/** Covers headers AND JSON body so a stalled list cannot leave the picker loading. */
const VOICE_LIST_TIMEOUT_MS = 10_000;

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<unknown> {
  const deadline = AbortSignal.timeout(VOICE_LIST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await withDeadline(fetchImpl(url, { headers, signal: deadline }), deadline);
  } catch {
    throw new VoiceListError();
  }
  if (!response.ok) throw new VoiceListError();
  try {
    return await withDeadline(response.json(), deadline);
  } catch {
    throw new VoiceListError();
  }
}

/** Validates shapes at the boundary; dedupes ids while preserving order. */
function collectVoices(
  raw: unknown,
  idKey: string,
  labelKey: string,
  keep?: (item: Record<string, unknown>) => boolean,
): VoiceOption[] {
  if (!Array.isArray(raw)) return [];
  const voices: VoiceOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const item = asRecord(entry);
    if (!item || (keep && !keep(item))) continue;
    const id = item[idKey];
    const label = item[labelKey];
    if (typeof id !== "string" || id.trim() === "" || typeof label !== "string") continue;
    if (seen.has(id)) continue;
    seen.add(id);
    voices.push({ id, label });
  }
  return voices;
}

async function listFishVoices(
  fetchImpl: typeof fetch,
  apiKey: string,
  language: VoiceLanguage,
): Promise<VoiceOption[]> {
  // One bounded request: `/model/default-voices` is itself the official voice
  // filter and needs no pagination. `language` selects en/zh/ms default sets;
  // the verified response is a bare array, with a paged `{items}` envelope
  // tolerated defensively. `licensed:false` is normal on these official
  // entries and is NOT an exclusion signal here.
  const url = `${FISH_VOICES_URL}?language=${encodeURIComponent(language)}`;
  const payload = await fetchJson(fetchImpl, url, {
    authorization: `Bearer ${apiKey}`,
  });
  const raw = Array.isArray(payload) ? payload : asRecord(payload)?.items;
  return collectVoices(raw, "_id", "title", (item) =>
    (item.type === undefined || item.type === "tts") &&
    (item.state === undefined || item.state === "trained"),
  );
}

async function listElevenLabsVoices(
  fetchImpl: typeof fetch,
  apiKey: string,
  maxPages: number,
): Promise<VoiceOption[]> {
  const voices: VoiceOption[] = [];
  const seen = new Set<string>();
  let token: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const url = token
      ? `${ELEVENLABS_VOICES_URL}&next_page_token=${encodeURIComponent(token)}`
      : ELEVENLABS_VOICES_URL;
    const payload = asRecord(
      await fetchJson(fetchImpl, url, { [XI_API_KEY_HEADER]: apiKey }),
    );
    // OWNER-021 (free tier): only premade voices are reachable via the API.
    for (const voice of collectVoices(payload?.voices, "voice_id", "name", (item) => item.category === "premade")) {
      if (seen.has(voice.id)) continue;
      seen.add(voice.id);
      voices.push(voice);
    }
    token =
      typeof payload?.next_page_token === "string" && payload.next_page_token !== ""
        ? payload.next_page_token
        : null;
    if (!payload?.has_more || !token) break;
  }
  return voices;
}

async function listGoogleVoices(
  fetchImpl: typeof fetch,
  apiKey: string,
  maxPages: number,
): Promise<VoiceOption[]> {
  const voices: VoiceOption[] = [];
  const seen = new Set<string>();
  let token: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const url = token
      ? `${GOOGLE_VOICES_URL}&page_token=${encodeURIComponent(token)}`
      : GOOGLE_VOICES_URL;
    const payload = asRecord(
      await fetchJson(fetchImpl, url, { [X_GOOG_API_KEY_HEADER]: apiKey }),
    );
    for (const voice of collectVoices(payload?.voices, "id", "display_name")) {
      if (seen.has(voice.id)) continue;
      seen.add(voice.id);
      voices.push(voice);
    }
    token =
      typeof payload?.next_page_token === "string" && payload.next_page_token !== ""
        ? payload.next_page_token
        : null;
    if (!token) break;
  }
  return voices;
}

/** Lists TTS voices for a stored or transient provider target. */
export async function listProviderVoices(
  target: VoiceListTarget,
  deps: VoiceListDeps = {},
): Promise<VoiceListResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const maxPages = Math.max(1, Math.min(deps.maxPages ?? MAX_PAGES, MAX_PAGES));

  let voices: VoiceOption[];
  let source: VoiceListResult["source"];
  let note: string | undefined;
  if (usesFishWire(target)) {
    voices = await listFishVoices(fetchImpl, target.apiKey, target.language ?? "en");
    source = "provider";
  } else if (usesElevenLabsWire(target)) {
    voices = await listElevenLabsVoices(fetchImpl, target.apiKey, maxPages);
    source = "provider";
  } else if (usesGoogleTtsWire(target)) {
    voices = await listGoogleVoices(fetchImpl, target.apiKey, maxPages);
    source = "provider";
  } else {
    // OpenAI and generic OpenAI-compatible endpoints have no voice list.
    voices = openAiVoicesForModel(target.modelId);
    source = "catalogue";
    note = CATALOGUE_NOTE;
  }
  if (voices.length === 0 && source === "provider") {
    note = "The provider returned no selectable voices for this key.";
  }
  return { voices, source, ...(note ? { note } : {}) };
}
