import { PRESET_MODEL_SUGGESTIONS, GOOGLE_TTS_MODEL_IDS } from "@/lib/providers/registry";
import { openAiVoicesForModel } from "@/lib/providers/voice-catalog";

/**
 * Interviewer voice adapter (TT-9/TT-26; ADR-0005/006, ADR-030 + OWNER-020/021).
 *
 * Provider dispatch: the exact configured model id is ALWAYS sent (never
 * substituted — Fish Audio silently serves its PAID s2.1-pro when the `model`
 * header is omitted, and the same rule holds for every other wire):
 *
 * - `elevenlabs` preset / api.elevenlabs.io base → native
 *   `POST {base}/v1/text-to-speech/{voiceId ?? modelId}?output_format=mp3_44100_128`
 *   with the `xi-api-key` header and JSON `{text, model_id}`. The path segment
 *   is a VOICE id; `model_id` always stays the exact configured model. The
 *   picker offers only `category === "premade"` voices (OWNER-021: free tier
 *   cannot use Voice Library voices through the API).
 * - `openai` preset / api.openai.com base (or any other OpenAI-compatible
 *   target) → `POST {base}/audio/speech` with Bearer key; body `voice` is the
 *   chosen voice or `OPENAI_COMPAT_DEFAULT_VOICE`.
 * - `google` preset → native Gemini TTS on `POST /v1beta/interactions` with
 *   `x-goog-api-key`, audio response format and a `speech_config` voice. Only
 *   the two approved Gemini TTS models are served; any other model fails
 *   closed. Custom OpenAI-compatible endpoints keep their unrestricted wire;
 *   the Gemini **realtime** voice path is unrelated.
 * - `fish-audio` preset / fish.audio base → native `POST {base}/v1/tts` with
 *   `model` request header = chosen voice id or the exact configured model.
 *
 * Credentials are used only for this outbound call; failures are sanitised so
 * no key or provider URL reaches the UI (NFR-SEC-008). The deadline covers the
 * WHOLE request, including body consumption, so a stalled provider loses its
 * voice rather than blocking the persisted turn.
 *
 * Wire literals (header names, endpoint paths, the OpenAI-compatible default
 * voice) come from the shared constants module (`@/lib/utils/constants`) so
 * the runtime and the probe can never drift apart.
 */
import {
  GOOGLE_INTERACTIONS_PATH,
  OPENAI_COMPAT_DEFAULT_VOICE,
  X_GOOG_API_KEY_HEADER,
  XI_API_KEY_HEADER,
} from "@/lib/utils/constants";

export interface TtsRoute {
  providerName: string;
  providerType: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  /** Capability-scoped voice choice (FR-PROVIDER-004); absent = default. */
  voiceId?: string;
}

export class TtsError extends Error {
  readonly code: "unsupported_provider" | "generation_failed" | "invalid_audio";

  constructor(
    code: "unsupported_provider" | "generation_failed" | "invalid_audio",
    message: string,
  ) {
    super(message);
    this.name = "TtsError";
    this.code = code;
  }
}

export interface TtsDeps {
  fetchImpl?: typeof fetch;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isFishAudio(route: TtsRoute): boolean {
  return (
    route.providerName === "fish-audio" ||
    hostOf(route.baseUrl) === "fish.audio" ||
    hostOf(route.baseUrl).endsWith(".fish.audio")
  );
}

function isElevenLabs(route: TtsRoute): boolean {
  return (
    route.providerName.toLowerCase() === "elevenlabs" ||
    hostOf(route.baseUrl) === "api.elevenlabs.io"
  );
}

/** Provider-default voice and style of the verified Gemini TTS native wire. */
export const GOOGLE_TTS_DEFAULT_VOICE = "Kore";
export const GOOGLE_TTS_SPEECH_STYLE = "cheerful and friendly";

function isGooglePresetTts(route: TtsRoute): boolean {
  return (
    route.providerType === "preset" &&
    route.providerName.toLowerCase() === "google" &&
    GOOGLE_TTS_MODEL_IDS.has(route.modelId)
  );
}

/**
 * Decodes the unary Interactions audio response. Only `steps[].content[]`
 * entries of `type: "audio"` with a base64 `data` field are speech; a text
 * step is not proof of synthesis (shared with the capability probe).
 */
export function googleAudioBytesFrom(payload: unknown): Uint8Array | null {
  if (!payload || typeof payload !== "object") return null;
  const steps = (payload as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return null;
  for (const step of steps) {
    if (!step || typeof step !== "object") continue;
    const content = (step as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { type?: unknown; data?: unknown };
      if (entry.type === "audio" && typeof entry.data === "string" && entry.data.length > 0) {
        const bytes = Buffer.from(entry.data, "base64");
        if (bytes.length > 0) return new Uint8Array(bytes);
      }
    }
  }
  return null;
}

/**
 * The documented Fish Audio model catalogue (owner-maintained register,
 * FR-ADMIN-004). The native wire always sends the configured id in the `model`
 * header, so an unrecognised id would reach Fish Audio and fail opaquely (or
 * silently serve a different paid model). Rejecting it up front keeps the
 * failure typed and leaves custom OpenAI-compatible ids unrestricted.
 */
const FISH_AUDIO_MODEL_IDS: ReadonlySet<string> = new Set(
  (PRESET_MODEL_SUGGESTIONS["fish-audio"]?.tts ?? []).map((model) => model.modelId),
);

function assertFishAudioModelSupported(route: TtsRoute): void {
  if (FISH_AUDIO_MODEL_IDS.has(route.modelId)) return;
  throw new TtsError(
    "unsupported_provider",
    "The configured Fish Audio voice model is not in the supported catalogue. Pick a listed Fish Audio model, or continue in text.",
  );
}

/** Presets whose native runtime wire is implemented here (ADR-030 + OWNER-020).
 * Google is checked separately because only two of its models have a TTS wire. */
const SUPPORTED_TTS_PRESETS: ReadonlySet<string> = new Set([
  "fish-audio",
  "elevenlabs",
  "openai",
]);

/**
 * Pre-flight gate for the TTS wire (fail closed, FR-PROVIDER-006). Checks the
 * PURE provider rule WITHOUT a network call so callers can reject before any
 * side effect (e.g. the room checks before persisting the turn):
 *   - a preset with an implemented native/OpenAI-compatible wire is supported;
 *   - any other preset is registry drift — a typed `unsupported_provider`
 *     beats a silent 502;
 *   - custom OpenAI-compatible endpoints are supported with unrestricted ids;
 *   - Fish Audio must use a documented model id (no paid-model substitution);
 *   - Google is supported only for the approved Gemini TTS models;
 *   - an OpenAI preset never offers a voice its selected model cannot use.
 */
export function assertTtsWireSupported(route: TtsRoute): void {
  if (route.providerType === "preset" && route.providerName.toLowerCase() === "google") {
    if (isGooglePresetTts(route)) return;
    throw new TtsError(
      "unsupported_provider",
      "This Google TTS model is not supported. Choose an approved Gemini TTS model, or continue in text.",
    );
  }
  if (
    route.providerType === "preset" &&
    !SUPPORTED_TTS_PRESETS.has(route.providerName.toLowerCase())
  ) {
    throw new TtsError(
      "unsupported_provider",
      "This provider has no interviewer voice wire. Configure a supported voice provider, or continue in text.",
    );
  }
  if (
    route.providerType === "preset" &&
    route.providerName === "openai" &&
    route.voiceId !== undefined &&
    !openAiVoicesForModel(route.modelId).some((voice) => voice.id === route.voiceId)
  ) {
    throw new TtsError(
      "unsupported_provider",
      "This voice is not available for the selected OpenAI TTS model. Pick another voice, or continue in text.",
    );
  }
  if (isFishAudio(route)) assertFishAudioModelSupported(route);
}

/**
 * One turn's audio is a per-turn enhancement, never a blocker (FR-INTERVIEW-003):
 * the reply is already persisted when synthesis runs, so a stalled provider must
 * lose its voice, not the turn. The deadline bounds the WHOLE request — connect,
 * headers AND body consumption — because a provider can stream headers promptly
 * and then stall mid-audio.
 */
const SYNTHESIS_TIMEOUT_MS = 30_000;

/** Settles with the promise unless the deadline aborts first. */
function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function synthesizeSpeech(
  route: TtsRoute,
  text: string,
  deps: TtsDeps = {},
): Promise<Uint8Array> {
  assertTtsWireSupported(route);
  const fetchImpl = deps.fetchImpl ?? fetch;
  const base = route.baseUrl.replace(/\/+$/, "");

  let url: string;
  let headers: Record<string, string>;
  let body: string;
  let googleWire = false;

  if (isElevenLabs(route)) {
    // The URL path segment is a premade VOICE id; the exact configured model
    // id stays in `model_id` (never substituted). OWNER-021: the picker only
    // offers premade voices because the free tier cannot use Voice Library.
    url = `${base}/v1/text-to-speech/${encodeURIComponent(route.voiceId ?? route.modelId)}?output_format=mp3_44100_128`;
    headers = { [XI_API_KEY_HEADER]: route.apiKey, "content-type": "application/json" };
    body = JSON.stringify({ text, model_id: route.modelId });
  } else if (isFishAudio(route)) {
    url = `${base}/v1/tts`;
    headers = {
      authorization: `Bearer ${route.apiKey}`,
      "content-type": "application/json",
    };
    // Fish Audio selects the voice via the `model` HEADER; a stored voice id
    // wins over the model name, but an unrecognised MODEL is still rejected
    // by the pre-flight gate (no paid-model substitution).
    headers["model"] = route.voiceId ?? route.modelId;
    body = JSON.stringify({ text, format: "mp3" });
  } else if (isGooglePresetTts(route)) {
    // Native Gemini TTS on the Interactions API: unary JSON whose speech
    // metadata carries the chosen (or default) prebuilt voice.
    googleWire = true;
    url = `${base}${GOOGLE_INTERACTIONS_PATH}`;
    headers = { [X_GOOG_API_KEY_HEADER]: route.apiKey, "content-type": "application/json" };
    body = JSON.stringify({
      model: route.modelId,
      input: [
        {
          type: "user_input",
          content: [
            {
              type: "text",
              text,
              annotations: [
                { type: "speech_metadata", style: GOOGLE_TTS_SPEECH_STYLE },
              ],
            },
          ],
        },
      ],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: route.voiceId ?? GOOGLE_TTS_DEFAULT_VOICE }] },
    });
  } else {
    // Custom OpenAI-compatible rows keep their configured base verbatim.
    url = `${base}/audio/speech`;
    headers = {
      authorization: `Bearer ${route.apiKey}`,
      "content-type": "application/json",
    };
    body = JSON.stringify({
      model: route.modelId,
      input: text,
      voice: route.voiceId ?? OPENAI_COMPAT_DEFAULT_VOICE,
      response_format: "mp3",
    });
  }

  const deadline = AbortSignal.timeout(SYNTHESIS_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(url, { method: "POST", headers, body, signal: deadline });
  } catch {
    throw new TtsError("generation_failed", "The configured voice provider could not be reached.");
  }
  if (!response.ok) {
    throw new TtsError("generation_failed", "The configured voice provider could not synthesise this turn.");
  }
  let bytes: Uint8Array;
  try {
    // Body consumption is raced against the same deadline: fetch aborting the
    // socket is not guaranteed to reject a half-read body on every runtime.
    if (googleWire) {
      // Gemini returns JSON (base64 audio steps), not raw audio bytes.
      bytes =
        googleAudioBytesFrom(await withDeadline(response.json(), deadline)) ??
        new Uint8Array(0);
    } else {
      bytes = new Uint8Array(await withDeadline(response.arrayBuffer(), deadline));
    }
  } catch {
    throw new TtsError("generation_failed", "The configured voice provider did not finish synthesising this turn.");
  }
  if (bytes.length === 0) {
    throw new TtsError("invalid_audio", "The configured voice provider returned no audio.");
  }
  return bytes;
}
