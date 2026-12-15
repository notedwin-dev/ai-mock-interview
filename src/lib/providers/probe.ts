import type { UserProviderConfiguration } from "@/generated/prisma/client";
import { db } from "@/lib/db";
// Reintroduced from the runtime batch: the realtime capability probe uses a
// short-lived native session token (never interview content) to prove the key.
// The WS URL is the verified target used by the final streaming-slice probe;
// typed token failures are classified by RealtimeTokenError below.
import {
  createRealtimeToken,
  ELEVENLABS_REALTIME_WS_URL,
  realtimeWireFor,
  RealtimeTokenError,
  type LiveSessionConfig,
} from "@/lib/interview/realtime-token";
import { capabilitiesJsonSchema, ProviderConfigError, validateProviderTarget } from "./config";
import { ProviderCryptoError, decryptApiKey } from "./encryption";
import {
  getPresetAdapter,
  PRESET_MODEL_LIST_WIRES,
  type Capability,
} from "./registry";
import { isGoogleWireTarget, usesGoogleTtsWire } from "./google-tts";
import { withDeadline } from "@/lib/utils/deadline";
import {
  GOOGLE_TTS_DEFAULT_VOICE,
  GOOGLE_TTS_SPEECH_STYLE,
  googleAudioBytesFrom,
} from "@/lib/ai/tts";
import { evaluateBaseUrl } from "./ssrf";
import { invalidateProviderCache } from "./route-cache";
import {
  decodeMsgpack,
  encodeMsgpack,
  probeWebSocketSession,
  type ProbeSocketFactory,
  type ServerFrameVerdict,
} from "./stream-probe";
import {
  ANTHROPIC_API_VERSION,
  ANTHROPIC_VERSION_HEADER_NAME,
  GOOGLE_INTERACTIONS_PATH,
  GOOGLE_OPENAI_COMPAT_PATH,
  OPENAI_COMPAT_DEFAULT_VOICE,
  X_API_KEY_HEADER,
  X_GOOG_API_KEY_HEADER,
  XI_API_KEY_HEADER,
} from "@/lib/utils/constants";

/**
 * Capability probe service (FR-PROVIDER-006): independently verifies, per
 * enabled capability, that the endpoint is reachable, the credential is
 * accepted and the exact selected model can perform the capability — without
 * ever sending real interview content. Results distinguish authentication,
 * missing endpoint, unsupported model/capability, quota/rate-limit and
 * provider/server failures; a probe failure never falls back to another
 * model or provider.
 *
 * Probe wire shapes:
 * - `openai` and every custom row speak the OpenAI-compatible wire
 *   (`GET /models`, `POST /chat/completions`, `POST /audio/speech`,
 *   `POST /audio/transcriptions`). A custom row whose Base URL points at
 *   `fish.audio` is probed on Fish's native TTS wire instead, matching the
 *   runtime TTS adapter (same URL test).
 * - `fish-audio` speaks its native TTS wire (`POST /v1/tts`, model selected
 *   by a request header).
 * - `google` speaks its native Gemini wire: ASR and TTS go through
 *   `POST /v1beta/interactions` with `x-goog-api-key` (the same resource
 *   shape the runtime ASR adapter uses); LLM/scorer run on the
 *   OpenAI-compatible surface at `{base}/v1beta/openai/chat/completions`
 *   with Bearer auth (verified against the official OpenAI-compatibility
 *   docs, 2026-11-25). The model list keeps the native
 *   `GET /v1beta/models` override.
 * - `anthropic` speaks its native Messages wire: LLM/scorer go through
 *   `POST /v1/messages` with `x-api-key` + `anthropic-version`; it has no
 *   model-list endpoint (404/405 there is "when supported", not a failure).
 * - `elevenlabs` speaks its native wire: TTS is
 *   `POST /v1/text-to-speech/{voice_id}` (exact model ID in the `model_id`
 *   body) and ASR is `POST /v1/speech-to-text`, both with `xi-api-key`;
 *   models are listed at `GET /v1/models` with the same header.
 *
 * Streaming-capable operations (owner directive 2026-11-26) are verified over
 * their native WebSocket wire and the socket is always closed when the probe
 * finishes (see stream-probe.ts):
 * - `realtime`: the minted short-lived session is opened over WSS before the
 *   capability is reported validated — a token alone proves only the HTTP
 *   setup call.
 * - Fish Audio live TTS: `wss://api.fish.audio/v1/tts/live` with the exact
 *   `model` connection header and a MessagePack `start` frame; Fish only
 *   synthesises after text plus `flush`, so the probe sends `start` (no text),
 *   one `text` frame and `flush`, then waits for `audio`.
 * - Fish Audio realtime ASR: `wss://api.fish.audio/v1/asr/realtime` with a
 *   MessagePack `config` frame; success is the `session_started` frame.
 * For both Fish capabilities WebSocket is the default; if the socket path
 * fails, the probe falls back to the documented native HTTP wire and says so
 * in the result detail (never a silent transport switch).
 * - Gemini Live transcription (`*-transcribe-live`): the BidiGenerateContent
 *   WSS endpoint, with a JSON `setup` frame carrying the exact model.
 * Batch TTS/ASR operations with no documented WebSocket wire keep their HTTP
 * probe; inventing an endpoint would verify nothing (ADR-029).
 *
 * Model-list discovery (FR-PROVIDER-009) lives in the same module and shares
 * the wire handling: presets without an override use `GET {base}/models`
 * (Bearer); registry overrides (Google: `GET /v1beta/models` with
 * `x-goog-api-key`) are honoured by both stored-row and candidate discovery.
 * DNS-rebinding/redirect pinning at connect time lands with the M2 adapter
 * transport (see ssrf.ts notes).
 *
 * Network access and row loading are injectable so tests stay hermetic; the
 * default implementation is the database + global fetch.
 */

export type ProbeErrorCode =
  | "network_unreachable"
  | "authentication_failed"
  | "endpoint_not_found"
  | "model_unsupported"
  | "rate_limited"
  | "provider_error";

export type CapabilityProbeStatus = "validated" | "failed" | "skipped";

export interface CapabilityProbeResult {
  capability: Capability;
  status: CapabilityProbeStatus;
  endpointReachable: boolean;
  credentialValid: boolean;
  /** Model IDs from the provider's model-list endpoint, when it supports one. */
  modelsDiscovered: string[] | null;
  /** Whether the exact selected model was accepted for this capability. */
  selectedModelAccepted: boolean | null;
  errorCode?: ProbeErrorCode;
  /** Human-readable failure detail; never includes credentials. */
  detail?: string;
}

export interface ConfigurationProbeResult {
  userProviderConfigurationId: string;
  providerName: string;
  /** Post-probe stored status: valid only when every capability validated. */
  credentialStatus: "unvalidated" | "valid" | "invalid";
  capabilities: CapabilityProbeResult[];
}

export interface ProbeDeps {
  load?: (
    userId: string,
    configurationId: string,
  ) => Promise<UserProviderConfiguration | null>;
  fetchImpl?: typeof fetch;
  /** Native realtime session setup (injectable so probes stay hermetic). */
  // Optional session supersedes the one-arg probe seam: one-arg stubs still
  // work, while the interview-shaped session can be injected when needed.
  realtimeToken?: (
    route: {
      providerName: string;
      providerType: string;
      baseUrl: string;
      modelId: string;
      apiKey: string;
    },
    session?: LiveSessionConfig,
  ) => Promise<{ token: string; url: string }>;
  /** Injectable WebSocket constructor for streaming probes (hermetic tests). */
  socketFactory?: ProbeSocketFactory;
  /**
   * Persists the post-probe credential status (default: the database).
   * `configurationVersion` is the version read when the probe started: the
   * write is conditioned on it so a replacement configuration is untouched.
   * `disable` is true exactly when the probe failed — a failed test must
   * prevent the capability being (or remaining) enabled (FR-PROVIDER-006).
   */
  save?: (
    configurationId: string,
    credentialStatus: "valid" | "invalid",
    disable: boolean,
    configurationVersion: number,
  ) => Promise<void>;
  /**
   * Drops the user's cached provider routes after a SUCCESSFUL status write
   * (valid or invalid, including the disable that follows a failed probe).
   * Default: the shared route cache. A failed write never reaches this hook.
   */
  invalidateCache?: (userId: string) => Promise<void>;
}

function loadStoredRow(
  userId: string,
  configurationId: string,
): Promise<UserProviderConfiguration | null> {
  return db.userProviderConfiguration.findFirst({
    where: { userProviderConfigurationId: configurationId, userId },
  });
}

function saveStoredStatus(
  configurationId: string,
  credentialStatus: "valid" | "invalid",
  disable: boolean,
  configurationVersion: number,
): Promise<void> {
  return db.userProviderConfiguration
    .update({
      // Version-conditioned: a row replaced or edited during this probe is
      // never stamped with a result produced with its old credential/model.
      where: { userProviderConfigurationId: configurationId, configurationVersion },
      data: { credentialStatus, ...(disable ? { isEnabled: false } : {}) },
    })
    .then(() => undefined);
}

/**
 * Shared HTTP-status → probe-error-code classification (FR-PROVIDER-006
 * taxonomy). `stage` distinguishes the model-list step from the capability
 * ping where credential provability differs.
 */
function classifyHttpFailure(
  status: number,
  stage: "models" | "capability",
  bodyText?: string,
): { errorCode: ProbeErrorCode; detail: string; endpointReachable: boolean; credentialValid: boolean } {
  if (status === 401 || status === 403) {
    return { errorCode: "authentication_failed", detail: "The provider rejected the API key.", endpointReachable: true, credentialValid: false };
  }
  if (status === 402) {
    // Quota family (FR-PROVIDER-006): the key authenticated, but the account
    // has no credit or payment for this model — never an auth rejection.
    return { errorCode: "rate_limited", detail: "The provider accepted the key but the account has no credit or payment for this model.", endpointReachable: true, credentialValid: true };
  }
  if (status === 404) {
    return { errorCode: "endpoint_not_found", detail: "The provider has no such endpoint.", endpointReachable: true, credentialValid: stage !== "models" };
  }
  if (status === 400 && stage === "capability" && /model/i.test(bodyText ?? "")) {
    return { errorCode: "model_unsupported", detail: "The provider rejected the selected model for this capability.", endpointReachable: true, credentialValid: true };
  }
  if (status === 429) {
    // Throttled, not rejected: the request reached the provider's processing
    // under the supplied key. Quota/rate-limit stays distinct from auth.
    return { errorCode: "rate_limited", detail: "The provider rate-limited the probe.", endpointReachable: true, credentialValid: true };
  }
  if (status >= 500) {
    return { errorCode: "provider_error", detail: "The provider reported a server error.", endpointReachable: true, credentialValid: stage !== "models" };
  }
  return { errorCode: "provider_error", detail: `The provider rejected the probe (HTTP ${status}).`, endpointReachable: true, credentialValid: stage !== "models" };
}

async function classifyProbeFailure(
  error: unknown,
): Promise<{ errorCode: ProbeErrorCode; detail: string; endpointReachable: boolean; credentialValid: boolean }> {
  if (error instanceof ProviderCryptoError) {
    // Fail closed (ADR-0005): a credential that cannot be decrypted means the
    // stored key is unusable — the user must re-save it. Never fall back.
    return { errorCode: "authentication_failed", detail: "The stored credential could not be decrypted; re-save the configuration.", endpointReachable: false, credentialValid: false };
  }
  if (error instanceof ProbeHttpError) {
    return classifyHttpFailure(error.status, error.stage, error.bodyText);
  }
  if (error instanceof ProbeTimeoutError) {
    // Fixed, privacy-safe copy: aborted fetches can carry provider text on
    // some runtimes, and none of it is safe to echo into a probe result.
    return {
      errorCode: "network_unreachable",
      detail: "The provider did not respond in time.",
      endpointReachable: false,
      credentialValid: false,
    };
  }
  if (error instanceof Error) {
    return { errorCode: "network_unreachable", detail: `The endpoint could not be reached. (${error.message})`, endpointReachable: false, credentialValid: false };
  }
  return { errorCode: "provider_error", detail: "The probe failed.", endpointReachable: false, credentialValid: false };
}

/**
 * ElevenLabs Scribe streaming speaks JSON frames whose event discriminator is
 * `message_type` (not `type`). Only `session_started` proves the session was
 * accepted; error frames (`auth_error`, `quota_exceeded`, generic `error`)
 * must fail the probe instead of being counted as success. Everything else is
 * informational and keeps the probe waiting (the overall timeout bounds it).
 * Rejection messages are fixed and taxonomy-safe — raw provider text is never
 * echoed because it may carry a credential. A generic setup error uses neutral
 * wording so it maps to `provider_error`, not `authentication_failed`: only an
 * auth-specific error may mark the credential invalid. The conversational
 * realtime wire is classified separately (see elevenLabsRealtimeFrameVerdict).
 */
export function elevenLabsFrameVerdict(frame: string | null): ServerFrameVerdict {
  if (!frame) return { kind: "ignored" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { kind: "ignored" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "ignored" };
  const object = parsed as { message_type?: unknown; error?: unknown };
  const type =
    typeof object.message_type === "string" ? object.message_type.toLowerCase() : "";
  const error =
    object.error && typeof object.error === "object"
      ? (object.error as { type?: unknown; code?: unknown })
      : null;
  const errorType = String(error?.type ?? error?.code ?? "").toLowerCase();
  const signal = `${type} ${errorType}`;
  if (/quota_exceeded|quota|rate[ _-]?limit|resource_exhausted|\b429\b/.test(signal)) {
    return { kind: "rejected", message: "The provider rate-limited the streaming session." };
  }
  if (/auth_error|unauthor|permission_denied|invalid.?api.?key/.test(signal)) {
    return {
      kind: "rejected",
      message: "The provider rejected the streaming session credential.",
    };
  }
  if (type === "error") {
    // Neutral wording maps to provider_error in probeWebSocketSession; the
    // "rejected" wording belongs only to the auth branch above.
    return { kind: "rejected", message: "The streaming session setup did not succeed." };
  }
  if (type === "session_started") return { kind: "accepted" };
  return { kind: "ignored" };
}

/**
 * ElevenLabs conversational realtime uses a different wire from Scribe: setup
 * is acknowledged by `session.created` / `session.updated` frames carrying a
 * `type` discriminator. This classifier is deliberately separate from
 * `elevenLabsFrameVerdict` so neither wire's field name changes the other.
 * Explicit auth/quota/error events still fail the probe; a generic setup error
 * stays neutral so a server-side failure cannot invalidate a valid credential.
 */
export function elevenLabsRealtimeFrameVerdict(frame: string | null): ServerFrameVerdict {
  if (!frame) return { kind: "ignored" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { kind: "ignored" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "ignored" };
  const object = parsed as { type?: unknown; error?: unknown };
  const type = typeof object.type === "string" ? object.type.toLowerCase() : "";
  const error =
    object.error && typeof object.error === "object"
      ? (object.error as { type?: unknown; code?: unknown })
      : null;
  const errorType = String(error?.type ?? error?.code ?? "").toLowerCase();
  const signal = `${type} ${errorType}`;
  if (/quota_exceeded|quota|rate[ _-]?limit|resource_exhausted|\b429\b/.test(signal)) {
    return { kind: "rejected", message: "The provider rate-limited the streaming session." };
  }
  if (/auth_error|unauthor|permission_denied|invalid.?api.?key/.test(signal)) {
    return {
      kind: "rejected",
      message: "The provider rejected the streaming session credential.",
    };
  }
  if (type === "error" || /error/.test(errorType)) {
    return { kind: "rejected", message: "The streaming session setup did not succeed." };
  }
  if (type === "session.created" || type === "session.updated") return { kind: "accepted" };
  return { kind: "ignored" };
}

/**
 * OpenAI's native realtime wires acknowledge setup with `session.created`
 * (Realtime) or `session.started` (GPT-Live). Error frames are sanitised the
 * same way as the other streaming classifiers.
 */
export function openAiRealtimeFrameVerdict(frame: string | null): ServerFrameVerdict {
  if (!frame) return { kind: "ignored" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { kind: "ignored" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "ignored" };
  const object = parsed as { type?: unknown; error?: unknown };
  const type = typeof object.type === "string" ? object.type.toLowerCase() : "";
  const error =
    object.error && typeof object.error === "object"
      ? (object.error as { type?: unknown; code?: unknown })
      : null;
  // `type` and `code` are independent fields: a generic `invalid_request_error`
  // type must not mask an auth/rate-limit `code`.
  const errorType = typeof error?.type === "string" ? error.type.toLowerCase() : "";
  const errorCode = typeof error?.code === "string" ? error.code.toLowerCase() : "";
  const signal = `${type} ${errorType} ${errorCode}`;
  if (/quota|rate[ _-]?limit|resource_exhausted|\b429\b/.test(signal)) {
    return { kind: "rejected", message: "The provider rate-limited the streaming session." };
  }
  if (/auth|unauthor|permission|invalid.?api.?key|\b401\b/.test(signal)) {
    return {
      kind: "rejected",
      message: "The provider rejected the streaming session credential.",
    };
  }
  if (type === "error" || errorType.length > 0 || errorCode.length > 0) {
    return { kind: "rejected", message: "The streaming session setup did not succeed." };
  }
  if (
    type === "session.created" ||
    type === "session.updated" ||
    type === "session.started"
  ) {
    return { kind: "accepted" };
  }
  return { kind: "ignored" };
}

/**
 * Gemini Live acknowledges setup with a `setupComplete` frame and then sends
 * `serverContent`. The live probe must require one of those, so an error frame
 * is a failure instead of "the provider sent something".
 */
export function googleLiveFrameVerdict(frame: string | null): ServerFrameVerdict {
  if (!frame) return { kind: "ignored" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    return { kind: "ignored" };
  }
  if (!parsed || typeof parsed !== "object") return { kind: "ignored" };
  const object = parsed as {
    setupComplete?: unknown;
    serverContent?: unknown;
    error?: unknown;
  };
  if (object.error) {
    return { kind: "rejected", message: "The streaming session setup did not succeed." };
  }
  if (object.setupComplete !== undefined || object.serverContent !== undefined) {
    return { kind: "accepted" };
  }
  return { kind: "ignored" };
}

/**
 * Fixed, category-preserving failure text for a WebSocket probe. The stream
 * probe's `detail` may echo provider text that was only prefix-redacted, so the
 * public result never forwards it.
 */
function streamFailureDetail(errorCode: ProbeErrorCode | undefined): string {
  switch (errorCode) {
    case "authentication_failed":
      return "The provider rejected the streaming session credential.";
    case "rate_limited":
      return "The provider rate-limited the streaming session.";
    case "network_unreachable":
      return "The provider streaming endpoint could not be reached.";
    case "model_unsupported":
      return "The provider does not support the selected streaming model.";
    case "endpoint_not_found":
      return "The provider streaming endpoint was not found.";
    default:
      return "The streaming session setup did not succeed.";
  }
}

/**
 * Fish Audio's WebSocket frames are MessagePack maps (Context7-verified), so
 * the first server frame must be decoded before any field is read. A generic
 * "any frame" success check would accept a `finish` with `reason: "error"`
 * (documented: `stop` = success, `error` = failure) and skip the HTTP fallback.
 * Rejection text is fixed/neutral so it maps to provider_error, never to an
 * authentication verdict inferred from provider text.
 */
const FISH_STREAM_REJECTION = "The Fish Audio streaming session setup did not succeed.";

function fishFrame(raw: Uint8Array | null | undefined): Record<string, unknown> | null {
  if (!raw || raw.byteLength === 0) return null;
  try {
    return decodeMsgpack(raw);
  } catch {
    // An unreadable frame carries no proof; the probe timeout bounds the wait.
    return null;
  }
}

/** Live TTS: only synthesis output or a successful `finish` proves the model. */
export function fishTtsFrameVerdict(
  _frame: string | null,
  raw?: Uint8Array | null,
): ServerFrameVerdict {
  const payload = fishFrame(raw);
  if (!payload) return { kind: "ignored" };
  const event = typeof payload.event === "string" ? payload.event.toLowerCase() : "";
  if (event === "error") return { kind: "rejected", message: FISH_STREAM_REJECTION };
  if (event === "finish") {
    const reason = typeof payload.reason === "string" ? payload.reason.toLowerCase() : "";
    if (reason === "error") return { kind: "rejected", message: FISH_STREAM_REJECTION };
    // Documented successful completion is `stop`; anything else is not proof.
    return reason === "stop" ? { kind: "accepted" } : { kind: "ignored" };
  }
  if (event === "audio") return { kind: "accepted" };
  // `start`/unknown events are informational; keep waiting for a decisive one.
  return { kind: "ignored" };
}

/** Realtime ASR: only `session_started` acknowledges the exact configured model. */
export function fishAsrFrameVerdict(
  _frame: string | null,
  raw?: Uint8Array | null,
): ServerFrameVerdict {
  const payload = fishFrame(raw);
  if (!payload) return { kind: "ignored" };
  const type = typeof payload.type === "string" ? payload.type.toLowerCase() : "";
  // Documented ASR errors carry `type: "error"` and an `error_type`; either
  // signal is an explicit failure, never a session acknowledgement.
  if (type === "error" || (typeof payload.error_type === "string" && payload.error_type.length > 0)) {
    return { kind: "rejected", message: FISH_STREAM_REJECTION };
  }
  return type === "session_started" ? { kind: "accepted" } : { kind: "ignored" };
}

/**
 * Native realtime token failures are typed (RealtimeTokenError). Classify them
 * by `errorCode`/`status` first so a "rate-limited" 429 or an auth rejection is
 * not misread by the message-only fallback below. That fallback stays for
 * provider SDK errors whose only signal is an embedded HTTP response. Every
 * returned `detail` is a fixed, generic string: raw provider text is never
 * echoed, because it may contain a credential of any shape (not just `sk_`).
 */
function describeRealtimeError(error: unknown): {
  errorCode: ProbeErrorCode;
  detail: string;
  endpointReachable: boolean;
} {
  if (error instanceof ProviderCryptoError) {
    return {
      errorCode: "authentication_failed",
      detail: "The stored credential could not be decrypted; re-save the configuration.",
      endpointReachable: false,
    };
  }
  if (error instanceof RealtimeTokenError) {
    const endpointReachable = error.status !== undefined;
    switch (error.errorCode) {
      case "authentication_failed":
        return {
          errorCode: "authentication_failed",
          detail: "The provider rejected the API key.",
          endpointReachable,
        };
      case "rate_limited":
        return {
          errorCode: "rate_limited",
          detail: "The provider rate-limited the realtime session request.",
          endpointReachable,
        };
      case "unsupported_provider":
        // No provider request was made — the wire is not implemented.
        return { errorCode: "model_unsupported", detail: error.detail, endpointReachable: false };
      case "provider_error":
      default:
        return {
          errorCode: "provider_error",
          detail: "The provider rejected the realtime session setup.",
          endpointReachable,
        };
    }
  }
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();
  const statusMatch = raw.match(/\b([45]\d{2})\b/);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  // `raw` is inspected only for the HTTP-status taxonomy below; none of it is
  // returned as a detail, so a key echoed by the provider cannot reach a
  // probe result (whatever its prefix/shape).

  if (/api[ _]?key not valid|api_key_invalid|invalid api key|unauthorized|permission_denied|authentication/.test(lower)) {
    return {
      errorCode: "authentication_failed",
      detail: "The provider rejected the API key.",
      endpointReachable: status !== null,
    };
  }
  if (/quota|rate[ _]?limit|resource_exhausted/.test(lower)) {
    return {
      errorCode: "rate_limited",
      detail: "The provider rate-limited the realtime session request.",
      endpointReachable: status !== null,
    };
  }
  if (status === 404 || /not[ _]?found|model.*(unsupported|not available)/.test(lower)) {
    return {
      errorCode: "model_unsupported",
      detail: "The provider does not expose the configured realtime model.",
      endpointReachable: status !== null,
    };
  }
  return {
    errorCode: "provider_error",
    detail: "The provider rejected the realtime session setup.",
    endpointReachable: status !== null,
  };
}

export class ProbeHttpError extends Error {
  readonly status: number;
  readonly stage: "models" | "capability";
  /** Sanitised provider error body text (never includes credentials). */
  readonly bodyText?: string;

  constructor(status: number, stage: "models" | "capability", bodyText?: string) {
    super(`Provider probe HTTP ${status} at ${stage}`);
    this.name = "ProbeHttpError";
    this.status = status;
    this.stage = stage;
    this.bodyText = bodyText;
  }
}

/**
 * A capability ping that exhausted its HTTP deadline (headers or body). The
 * deadline covers both phases, so a provider that sends headers promptly and
 * then stalls cannot leave the capability test pending forever.
 */
class ProbeTimeoutError extends Error {
  constructor() {
    super("Provider probe request timed out");
    this.name = "ProbeTimeoutError";
  }
}

/** Covers the whole capability ping: connect, headers AND body consumption. */
const HTTP_PROBE_TIMEOUT_MS = 30_000;

/**
 * Presets the probe can verify natively: every approved preset has a
 * documented wire the probe speaks (see the capability ping below) — the
 * OpenAI-compatible shape for `openai`/`deepseek`/`zai-glm`/`qwen`, the
 * native Gemini wire for `google`, the native Messages wire for `anthropic`,
 * the native `xi-api-key` wires for `elevenlabs` and the native TTS wire for
 * `fish-audio`. No preset is silently "validated" on a wire that is not
 * actually exercised: a capability without a verified wire for a preset
 * stays on its native wire or fails closed.
 */
const PROBEABLE_PRESETS = new Set<string>([
  "openai",
  "anthropic",
  "google",
  "elevenlabs",
  "fish-audio",
  "deepseek",
  "zai-glm",
  "qwen",
]);

/**
 * Fish-shaped URL test — byte-for-byte the runtime TTS adapter's check
 * (src/lib/ai/tts.ts): a custom row whose Base URL points at `fish.audio`
 * must be probed on the same native TTS wire the runtime uses, not on an
 * OpenAI-shaped endpoint the runtime would never hit.
 */
const FISH_AUDIO_URL_RE = /^https?:\/\/(?:[^/]*\.)?fish\.audio(?:[/:]|$)/i;

/**
 * Verified native streaming endpoints (owner directive 2026-11-26: probe
 * streaming-capable models over WebSocket, then close the socket).
 * - Fish Audio live TTS: official API reference `/api-reference/endpoint/
 *   websocket/tts-live` (fetched 2026-11-26).
 * - Google Gemini Live: the exact BidiGenerateContent endpoint the app's
 *   streaming ASR adapter uses (`src/lib/ai/live-transcribe.ts`).
 * - ElevenLabs Realtime: `ELEVENLABS_REALTIME_WS_URL` from the token minter.
 * Batch TTS/ASR operations that have no documented WebSocket wire keep their
 * HTTP probe — an invented endpoint would verify nothing (ADR-029).
 */

/**
 * Canonical provider hosts used by the runtime adapters (llm.ts, tts.ts,
 * asr.ts): a custom row whose Base URL points at one of these hosts speaks the
 * provider's native wire, whatever the row is named. Other custom hosts keep
 * the generic OpenAI-compatible handling.
 */
const ELEVENLABS_API_HOST = "api.elevenlabs.io";
const ANTHROPIC_API_HOST = "api.anthropic.com";
const OPENAI_API_HOST = "api.openai.com";

function isOpenAiRealtimeRow(
  providerName: string,
  providerType: string,
  baseUrl: string,
  modelId: string,
): boolean {
  if (!modelId) return false;
  if (providerType === "preset" && providerName === "openai") return true;
  return hostOf(baseUrl) === OPENAI_API_HOST;
}

/**
 * Native OpenAI realtime uses two wires: `gpt-live-*` opens `/live/sessions`
 * and starts a session frame; `gpt-realtime*` opens `/realtime?model=...` and
 * acknowledges immediately. LiveKit's own models use the same endpoints.
 */
function openAiRealtimeSocket(
  baseUrl: string,
  modelId: string,
  apiKey: string,
): { url: string; headers: Record<string, string>; openFrame?: string } {
  const url = new URL(baseUrl || "https://api.openai.com/v1");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let pathname = url.pathname.replace(/\/+$/, "");
  const live = modelId.startsWith("gpt-live");
  if (live) {
    if (!pathname.endsWith("/live/sessions")) pathname = `${pathname}/live/sessions`;
  } else {
    if (!pathname.endsWith("/realtime")) pathname = `${pathname}/realtime`;
    url.searchParams.set("model", modelId);
  }
  url.pathname = pathname;
  return {
    url: url.toString(),
    headers: {
      authorization: `Bearer ${apiKey}`,
      "user-agent": "AIMIS capability probe",
    },
    ...(live
      ? {
          openFrame: JSON.stringify({
            type: "session.start",
            event_id: "aimis_probe",
            session: {
              model: modelId,
              instructions: "Connectivity probe only.",
              audio: {
                format: { type: "audio/pcm", rate: 24000 },
                output: { voice: "marin" },
              },
            },
          }),
        }
      : {}),
  };
}

function hostOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Native Gemini resources live at the provider ORIGIN. A custom row may carry
 * a compatibility path in its Base URL; appending `/v1beta/interactions` to
 * that path would probe an endpoint that does not exist (PR #14 review).
 * Generic OpenAI-compatible gateways keep their configured paths verbatim.
 */
function googleNativeUrl(baseUrl: string, path: string): string {
  return `${new URL(baseUrl).origin}${path}`;
}

/**
 * The ElevenLabs TTS URL path segment is a VOICE id, not a model id — the
 * exact configured model id stays in the `model_id` body field. This is the
 * premade voice from the documented text-to-speech example: a catalogue
 * constant, not a user-selected voice or a model substitution.
 */
const ELEVENLABS_PROBE_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb";
/** Fixed prebuilt Gemini voice for the probe — a catalogue constant, never user data. */
const GOOGLE_PROBE_VOICE_ID = GOOGLE_TTS_DEFAULT_VOICE;
const FISH_AUDIO_WS_TTS_PATH = "/v1/tts/live";
const FISH_AUDIO_WS_ASR_PATH = "/v1/asr/realtime";
/**
 * Fish Audio's free tier accepts the socket immediately but queues synthesis,
 * so the first `audio` frame can arrive long after the handshake. Measured
 * 6 Dec 2026 on `s2.1-pro-free`: ~0.7-0.9 s when idle and up to ~30 s when the
 * account is queueing. The probe only asks for one word, so a 25 s bound
 * separates "busy queue" from a socket that will never answer without making
 * the owner wait for the full provider backlog.
 */
const FISH_TTS_PROBE_TIMEOUT_MS = 25_000;
// Google's documented Live API endpoint uses a DOT between the service and
// method names: `...GenerativeService.BidiGenerateContent`. A slash there
// returns HTTP 404 during the WebSocket handshake. Verified against
// https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket
const GOOGLE_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/**
 * Runs the probe for one configuration and returns per-capability results.
 * Nothing here logs or persists credentials; the stored credential status is
 * updated only through the caller-facing status write-back (slice continues).
 */
export async function probeProviderConfiguration(
  userId: string,
  configurationId: string,
  deps: ProbeDeps = {},
): Promise<ConfigurationProbeResult> {
  const load = deps.load ?? loadStoredRow;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const socketFactory = deps.socketFactory;
  const save = deps.save ?? saveStoredStatus;
  const invalidateCache = deps.invalidateCache ?? invalidateProviderCache;

  const row = await load(userId, configurationId);
  if (!row) {
    throw new ProviderConfigError("not_found", "Provider configuration not found.");
  }

  const configurationVersion = row.configurationVersion;
  const capabilities = capabilitiesJsonSchema.parse(row.capabilitiesJson);
  const results: CapabilityProbeResult[] = [];

  // Fish-shaped rows speak a native wire instead of OpenAI-compatible
  // endpoints (same URL test as the runtime TTS adapter), and they have no
  // OpenAI-shaped model list (`GET /model` lists community voices, not TTS
  // models) — so no model list is ever consumed.
  const effectiveBaseUrl =
    row.providerType === "preset"
      ? getPresetAdapter(row.providerName)?.defaultBaseUrl ?? null
      : row.baseUrl;
  const customBaseUrl = row.providerType === "custom" ? row.baseUrl : null;
  const isFishAudioPreset =
    (row.providerType === "preset" && row.providerName === "fish-audio") ||
    (customBaseUrl !== null && FISH_AUDIO_URL_RE.test(customBaseUrl));
  // Native-wire selection matches the runtime adapters: preset name OR the
  // canonical host on a custom row (which may be named something else). The
  // streaming probes below share these selectors so a custom canonical-host
  // row gets the same native WS treatment as its preset counterpart.
  const isElevenLabsWire =
    (row.providerType === "preset" && row.providerName === "elevenlabs") ||
    (row.providerType === "custom" && hostOf(customBaseUrl) === ELEVENLABS_API_HOST);
  const isAnthropicWire =
    (row.providerType === "preset" && row.providerName === "anthropic") ||
    (row.providerType === "custom" && hostOf(customBaseUrl) === ANTHROPIC_API_HOST);
  // Custom rows that point at Google's canonical host must speak Google's
  // native wires, exactly like the runtime ASR adapter does; otherwise the
  // OpenAI-shaped ping would be rejected as an unsupported model. The shared
  // selector (also used by the runtime TTS adapter and voice discovery) keeps
  // the probe and the synthesis wire identical for a saved row.
  const isGoogleWire = isGoogleWireTarget(row);

  for (const capability of Object.keys(capabilities) as Capability[]) {
    const settings = capabilities[capability]!;
    const usesGoogleTts = usesGoogleTtsWire({
      providerType: row.providerType,
      providerName: row.providerName,
      baseUrl: row.baseUrl,
      modelId: settings.modelId,
    });
    // Google TTS now has a verified native wire, but only for the two approved
    // Gemini TTS models. Fail closed BEFORE any network call for every other
    // model so an unsupported configuration can never be marked valid.
    if (capability === "tts" && isGoogleWire && !usesGoogleTts) {
      results.push({
        capability,
        status: "failed",
        endpointReachable: false,
        credentialValid: false,
        modelsDiscovered: null,
        selectedModelAccepted: null,
        errorCode: "model_unsupported",
        detail: "This Google TTS model is not supported. Choose an approved Gemini TTS model.",
      });
      continue;
    }

    // Native realtime sessions (Gemini Live, OpenAI Realtime) negotiate the
    // provider's own realtime protocol — they must never be driven over the
    // OpenAI-compatible wires below. Native realtime verification lands with
    // the realtime interview runtime (register Option A, built after the
    // custom pipeline is stable), so realtime reports skipped: status-neutral,
    // exactly like the not-yet-adaptered presets.
    if (capability === "realtime") {
      // Combine both sides: keep the injectable Gemini Live session-token
      // verification and the sanitised realtime error classification from the
      // runtime batch, while keeping our status-neutral wording for a config
      // that cannot be verified here. No interview content ever crosses a wire.
      const presetBase =
        row.providerType === "preset" ? getPresetAdapter(row.providerName)?.defaultBaseUrl : null;
      const realtimeBase = presetBase ?? row.baseUrl ?? "";
      // Gemini Live and ElevenLabs Realtime both mint server-side short-lived
      // session secrets over their own native wire; both can be validated here.
      // Admission, minting and socket classification share ONE identity: preset
      // labels keep their wires, custom rows use their canonical host whatever
      // the label says. An injected minter stays admissible for hermetic tests.
      // Other targets stay status-neutral (skipped).
      const realtimeWire = realtimeWireFor({
        providerType: row.providerType as "custom" | "preset",
        providerName: row.providerName,
        baseUrl: realtimeBase,
      });
      const isOpenAiRealtime = isOpenAiRealtimeRow(
        row.providerName,
        row.providerType,
        realtimeBase,
        settings.modelId,
      );
      const isNativeRealtime =
        Boolean(deps.realtimeToken) || realtimeWire !== null || isOpenAiRealtime;
      if (!isNativeRealtime) {
        results.push({
          capability,
          status: "skipped",
          endpointReachable: false,
          credentialValid: false,
          modelsDiscovered: null,
          selectedModelAccepted: null,
          // Both fixes: name the verified wires and stay status-neutral —
          // no chat wire is contacted and no interview content is sent.
          detail: "Realtime verification is available for Gemini Live and ElevenLabs configurations only; this test does not contact the chat wires.",
        });
        continue;
      }
      try {
        const apiKey = decryptApiKey(new TextDecoder().decode(row.encryptedApiKey!));
        if (isOpenAiRealtime) {
          const target = openAiRealtimeSocket(realtimeBase, settings.modelId, apiKey);
          const stream = await probeWebSocketSession({
            url: target.url,
            headers: target.headers,
            ...(target.openFrame ? { openFrame: target.openFrame } : {}),
            awaitServerFrame: true,
            classifyFrame: openAiRealtimeFrameVerdict,
            factory: socketFactory,
          });
          results.push(
            stream.ok
              ? {
                  capability,
                  status: "validated",
                  endpointReachable: true,
                  credentialValid: true,
                  modelsDiscovered: null,
                  selectedModelAccepted: null,
                  detail: `${stream.detail} The native OpenAI realtime wire accepted the session.`,
                }
              : {
                  capability,
                  status: "failed",
                  endpointReachable: stream.endpointReachable,
                  credentialValid:
                    stream.errorCode === "rate_limited" ||
                    stream.errorCode === "provider_error",
                  modelsDiscovered: null,
                  selectedModelAccepted: null,
                  errorCode: stream.errorCode,
                  detail: streamFailureDetail(stream.errorCode),
                },
          );
          continue;
        }
        // The live token API needs a neutral session config (no interview
        // content). The real minter also receives the probe's injected fetch
        // so ElevenLabs' native client-secret mint stays hermetic in tests.
        const probeInstructions = "Connectivity probe only — no interview content is sent.";
        const route = {
          providerName: row.providerName,
          providerType: row.providerType as "custom" | "preset",
          baseUrl: realtimeBase,
          modelId: settings.modelId,
          apiKey,
        };
        const session = deps.realtimeToken
          ? await deps.realtimeToken(route, {
              instructions: probeInstructions,
              sessionConfig: { instructions: probeInstructions },
            })
          : await createRealtimeToken(
              route,
              {
                instructions: probeInstructions,
                sessionConfig: { instructions: probeInstructions },
              },
              { fetchImpl },
            );
        if (!session.token || !session.url) throw new Error("empty realtime session");

        // A minted token alone proves only the HTTP setup call. Probe the
        // actual streaming wire with the short-lived secret, then CLOSE the
        // socket (owner directive 2026-11-26). No interview audio is sent.
        // Same identity as admission/minting, with the minted URL as a fallback
        // for injected test sessions that do not carry a canonical host.
        const isGoogleSession =
          realtimeWire === "google" ||
          session.url.includes("generativelanguage.googleapis.com");
        const isElevenLabsSession =
          realtimeWire === "elevenlabs" ||
          session.url.startsWith(ELEVENLABS_REALTIME_WS_URL);
        // Google's minter returns the bare WSS URL plus a short-lived token;
        // the SDK itself authenticates by appending `access_token` to that URL.
        // ElevenLabs keeps the token in an Authorization header instead.
        const socketUrl = isGoogleSession
          ? `${session.url}${session.url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(session.token)}`
          : session.url;
        const openFrame = isGoogleSession
          ? JSON.stringify({
              setup: {
                model: settings.modelId.startsWith("models/")
                  ? settings.modelId
                  : `models/${settings.modelId}`,
                generationConfig: { responseModalities: ["AUDIO"] },
              },
            })
          : isElevenLabsSession
            ? JSON.stringify({
                type: "session.update",
                session: { model: settings.modelId, modalities: ["audio"] },
              })
            : undefined;
        const stream = await probeWebSocketSession({
          url: socketUrl,
          ...(isElevenLabsSession
            ? {
                headers: { authorization: `Bearer ${session.token}` },
                // Conversational realtime acknowledges setup with session.created /
                // session.updated (type discriminator), not Scribe's message_type.
                classifyFrame: elevenLabsRealtimeFrameVerdict,
              }
            : isGoogleSession
              ? {
                  // Gemini Live answers with setupComplete/serverContent and reports
                  // setup failures as `error` frames; without this check an error
                  // frame would be accepted as a valid session.
                  classifyFrame: googleLiveFrameVerdict,
                }
              : {}),
          ...(openFrame ? { openFrame } : {}),
          awaitServerFrame: true,
          factory: socketFactory,
        });
        if (!stream.ok) {
          results.push({
            capability,
            status: "failed",
            endpointReachable: stream.endpointReachable,
            // A quota/provider rejection happened after authentication, so
            // the credential itself is still proven valid.
            credentialValid:
              stream.errorCode === "rate_limited" ||
              stream.errorCode === "provider_error",
            modelsDiscovered: null,
            selectedModelAccepted: null,
            errorCode: stream.errorCode,
            detail: stream.detail,
          });
          continue;
        }
        results.push({
          capability,
          status: "validated",
          endpointReachable: true,
          credentialValid: true,
          modelsDiscovered: null,
          selectedModelAccepted: null,
          detail: `${stream.detail} The realtime session token was accepted.`,
        });
      } catch (error) {
        const reason = describeRealtimeError(error);
        results.push({
          capability,
          status: "failed",
          endpointReachable: reason.endpointReachable,
          credentialValid: false,
          modelsDiscovered: null,
          selectedModelAccepted: null,
          errorCode: reason.errorCode,
          detail: reason.detail,
        });
      }
      continue;
    }

    // Base URL: custom rows carry their own; presets resolve via the
    // registry. A preset without a probeable wire stays skipped — never
    // silently "validated".
    const baseUrl = effectiveBaseUrl;
    if (
      row.providerType === "preset" &&
      !PROBEABLE_PRESETS.has(row.providerName)
    ) {
      results.push({
        capability,
        status: "skipped",
        endpointReachable: false,
        credentialValid: false,
        modelsDiscovered: null,
        selectedModelAccepted: null,
        detail: "Capability probe requires the provider's M2 adapter.",
      });
      continue;
    }

    const urlDecision = evaluateBaseUrl(baseUrl ?? "");
    if (!urlDecision.ok) {
      results.push({
        capability,
        status: "failed",
        endpointReachable: false,
        credentialValid: false,
        modelsDiscovered: null,
        selectedModelAccepted: null,
        errorCode: "network_unreachable",
        detail: "The configured Base URL is not a usable endpoint.",
      });
      continue;
    }

    // Set only when a streaming probe was attempted but its socket failed;
    // the documented native HTTP wire is then used and the detail says so.
    // Declared outside the try so the failure path can describe the fallback.
    let streamingFallback: string | null = null;
    try {
      const apiKey = decryptApiKey(new TextDecoder().decode(row.encryptedApiKey!));
      const headers = { authorization: `Bearer ${apiKey}` };

      // Step 1: model-list discovery (when the provider supports it), on the
      // same wire as model discovery (FR-PROVIDER-009). Auth and rate-limit
      // rejections are real verification failures; a missing list endpoint
      // (404/405) returns null and is not a capability failure. Fish-shaped
      // rows (`GET /model` lists community voices, not TTS models) have no such
      // endpoint, so nothing is requested; ElevenLabs uses GET /v1/models.
      let modelsDiscovered: string[] | null = null;
      if (!isFishAudioPreset) {
        modelsDiscovered = await fetchModelList(
          urlDecision.normalizedUrl,
          apiKey,
          isGoogleWire
            ? "google"
            : isElevenLabsWire
              ? "elevenlabs"
              : row.providerType === "preset"
                ? row.providerName
                : null,
          fetchImpl,
        );
      }

      // Step 2: capability-specific ping with no real interview content.
      // Each capability gets its own endpoint and wire shape on the wire the
      // RUNTIME uses for this row — the probe must never validate a
      // configuration through an endpoint the runtime would not hit. The
      // LLM-shaped ping (chat/completions) serves llm and scorer.
      const root = stripTrailingSlash(urlDecision.normalizedUrl);
      const wsRoot = root
        .replace(/^http:\/\//i, "ws://")
        .replace(/^https:\/\//i, "wss://");
      // Fish Audio's low-latency TTS is a WebSocket wire (MessagePack frames,
      // model selected by the connection header). WebSocket is the default;
      // only if the socket fails do we fall through to the native HTTP POST.
      // An unknown model silently falls back at the provider, so the exact
      // model is always sent on the connection rather than guessed.
      if (capability === "tts" && isFishAudioPreset) {
        const stream = await probeWebSocketSession({
          url: `${wsRoot}${FISH_AUDIO_WS_TTS_PATH}`,
          headers: { authorization: `Bearer ${apiKey}`, model: settings.modelId },
          // Fish buffers text until `flush`: a lone `start` (even one carrying
          // text) never produces a frame and the probe timed out. Mirror the
          // runtime wire: start without text, one text frame, then flush,
          // and accept the first `audio` frame. No `stop`, so the provider is
          // never asked to synthesise more than the single probe word.
          openFrames: [
            encodeMsgpack({
              event: "start",
              request: {
                text: "",
                format: "pcm",
                sample_rate: 24_000,
                latency: "low",
                // The runtime wire sends the candidate's saved voice as
                // `reference_id`. Sending it here as well means an unknown or
                // deleted voice fails the test instead of passing on a voice
                // the interview cannot actually use ("Reference not found"
                // comes back as an error frame, which fishTtsFrameVerdict
                // rejects). No substitution: an invalid voice is reported.
                ...(settings.voiceId ? { reference_id: settings.voiceId } : {}),
              },
            }),
            encodeMsgpack({ event: "text", text: "ping" }),
            encodeMsgpack({ event: "flush" }),
          ],
          // Decode the MessagePack reply: a `finish` with reason "error" (or an
          // error event) must fail this wire, not count as a successful ping.
          classifyFrame: fishTtsFrameVerdict,
          awaitServerFrame: true,
          timeoutMs: FISH_TTS_PROBE_TIMEOUT_MS,
          factory: socketFactory,
        });
        if (stream.ok) {
          results.push({
            capability,
            status: "validated",
            endpointReachable: true,
            credentialValid: true,
            modelsDiscovered: null,
            selectedModelAccepted: null,
            detail: stream.detail,
          });
          continue;
        }
        streamingFallback = stream.detail;
      }

      let pingUrl: string;
      let pingRequest: RequestInit;
      if (capability === "tts") {
        if (isFishAudioPreset) {
          // Native Fish Audio TTS: model selection travels in the `model`
          // request header — omitting it silently serves the PAID s2.1-pro —
          // so the header always carries the exact configured model id.
          pingUrl = `${root}/v1/tts`;
          pingRequest = {
            method: "POST",
            headers: { ...headers, "content-type": "application/json", model: settings.modelId },
            body: JSON.stringify({ text: "ping", format: "mp3" }),
          };
        } else if (usesGoogleTts) {
          // Native Gemini TTS on the exact configured model. The fixed
          // prebuilt voice and style are catalogue constants (never the
          // candidate's saved voice), so the probe never sends interview
          // content or user-chosen styling. This is the same wire selector
          // the runtime synthesis adapter uses.
          pingUrl = googleNativeUrl(root, GOOGLE_INTERACTIONS_PATH);
          pingRequest = {
            method: "POST",
            headers: { [X_GOOG_API_KEY_HEADER]: apiKey, "content-type": "application/json" },
            body: JSON.stringify({
              model: settings.modelId,
              input: [
                {
                  type: "user_input",
                  content: [
                    {
                      type: "text",
                      text: "ping",
                      annotations: [
                        { type: "speech_metadata", style: GOOGLE_TTS_SPEECH_STYLE },
                      ],
                    },
                  ],
                },
              ],
              response_format: { type: "audio" },
              generation_config: { speech_config: [{ voice: GOOGLE_PROBE_VOICE_ID }] },
            }),
          };
        } else if (isElevenLabsWire) {
          // Native ElevenLabs TTS: the documented URL path segment is the
          // VOICE id (a premade catalogue voice), while the exact configured
          // model ID travels in `model_id` in the body — never substituted.
          // Audio bytes in the 2xx response prove the model can synthesise.
          pingUrl = `${root}/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_PROBE_VOICE_ID)}`;
          pingRequest = {
            method: "POST",
            headers: { [XI_API_KEY_HEADER]: apiKey, "content-type": "application/json" },
            body: JSON.stringify({
              text: "ping",
              model_id: settings.modelId,
              voice_settings: { stability: 0.5, similarity_boost: 0.75, use_speaker_boost: true },
            }),
          };
        } else {
          // OpenAI-compatible TTS (the `openai` preset and every non-fish
          // custom row).
          pingUrl = `${root}/audio/speech`;
          pingRequest = {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({
              model: settings.modelId,
              input: "ping",
              voice: OPENAI_COMPAT_DEFAULT_VOICE,
              response_format: "mp3",
            }),
          };
        }
      } else if (capability === "asr") {
        // Fish Audio realtime transcription (Context7-verified): a MessagePack
        // `config` frame must be acknowledged with `session_started`. WSS is
        // the default; the native HTTP /v1/asr wire below is the fallback.
        if (isFishAudioPreset) {
          const stream = await probeWebSocketSession({
            url: `${wsRoot}${FISH_AUDIO_WS_ASR_PATH}`,
            headers: { authorization: `Bearer ${apiKey}`, model: settings.modelId },
            openFrame: encodeMsgpack({
              type: "config",
              audio: { format: "pcm_s16le", sample_rate: 16000, channels: 1 },
              turn_detection: { mode: "auto", eager: true },
              results: { drafts: true },
            }),
            // Decode the MessagePack reply: only `session_started` proves the
            // exact configured model was accepted; an error frame must fail.
            classifyFrame: fishAsrFrameVerdict,
            awaitServerFrame: true,
            factory: socketFactory,
          });
          if (stream.ok) {
            results.push({
              capability,
              status: "validated",
              endpointReachable: true,
              credentialValid: true,
              modelsDiscovered: null,
              selectedModelAccepted: null,
              detail: stream.detail,
            });
            continue;
          }
          streamingFallback = stream.detail;
        }

        // ElevenLabs realtime Scribe streams over its own WSS wire (Context7-
        // verified): `xi-api-key` + exact `model_id` query, and the server
        // sends `session_started` once the session is accepted. Batch Scribe
        // models keep the HTTP /v1/speech-to-text wire below as fallback.
        if (isElevenLabsWire && /realtime|scribe_v3_live/i.test(settings.modelId)) {
          const stream = await probeWebSocketSession({
            url: `${wsRoot}/v1/speech-to-text/realtime?model_id=${encodeURIComponent(settings.modelId)}`,
            headers: { [XI_API_KEY_HEADER]: apiKey },
            // Error frames must not be mistaken for `session_started`.
            classifyFrame: elevenLabsFrameVerdict,
            awaitServerFrame: true,
            factory: socketFactory,
          });
          if (stream.ok) {
            results.push({
              capability,
              status: "validated",
              endpointReachable: true,
              credentialValid: true,
              modelsDiscovered: null,
              selectedModelAccepted: null,
              detail: stream.detail,
            });
            continue;
          }
          streamingFallback = stream.detail;
        }

        // Gemini Live transcription models speak WebSocket, not the batch
        // Interactions wire. Open one session with the exact model, then
        // close it — never leave a live socket running after the probe.
        if (isGoogleWire && settings.modelId.includes("transcribe-live")) {
          const stream = await probeWebSocketSession({
            url: `${GOOGLE_LIVE_WS_URL}?key=${encodeURIComponent(apiKey)}`,
            openFrame: JSON.stringify({
              setup: {
                model: settings.modelId.startsWith("models/")
                  ? settings.modelId
                  : `models/${settings.modelId}`,
                generationConfig: { responseModalities: ["TEXT"] },
                inputAudioTranscription: {},
              },
            }),
            // Same Gemini Live wire as realtime: setup errors must fail the probe
            // instead of being accepted as "the provider sent something".
            classifyFrame: googleLiveFrameVerdict,
            awaitServerFrame: true,
            factory: socketFactory,
          });
          if (!stream.ok) {
            results.push({
              capability,
              status: "failed",
              endpointReachable: stream.endpointReachable,
              // A quota/provider rejection happened after authentication, so
              // the credential itself is still proven valid.
              credentialValid:
                stream.errorCode === "rate_limited" ||
                stream.errorCode === "provider_error",
              modelsDiscovered: null,
              selectedModelAccepted: null,
              errorCode: stream.errorCode,
              detail: stream.detail,
            });
            continue;
          }
          results.push({
            capability,
            status: "validated",
            endpointReachable: true,
            credentialValid: true,
            modelsDiscovered,
            selectedModelAccepted: modelsDiscovered?.includes(settings.modelId) ?? null,
          });
          continue;
        }
        if (isFishAudioPreset) {
          // Fallback only: the documented native Fish ASR wire (POST /v1/asr,
          // Bearer key + exact `model` header, multipart `audio`). Reached
          // only when the realtime WebSocket probe did not work.
          pingUrl = `${root}/v1/asr`;
          const form = new FormData();
          form.append(
            "audio",
            new Blob([synthesisedProbeWav()], { type: "audio/wav" }),
            "probe.wav",
          );
          pingRequest = {
            method: "POST",
            headers: { ...headers, model: settings.modelId },
            body: form,
          };
        } else if (isGoogleWire) {
          // Native Gemini ASR: the Interactions API with inline audio — the
          // exact wire (and `models/<id>` resource shape) the runtime ASR
          // adapter uses. The synthesised probe WAV never comes from a real
          // interview or microphone.
          const wavBytes = new Uint8Array(synthesisedProbeWav());
          pingUrl = googleNativeUrl(root, GOOGLE_INTERACTIONS_PATH);
          pingRequest = {
            method: "POST",
            headers: { [X_GOOG_API_KEY_HEADER]: apiKey, "content-type": "application/json" },
            body: JSON.stringify({
              model: settings.modelId.startsWith("models/")
                ? settings.modelId
                : `models/${settings.modelId}`,
              input: [
                { type: "audio", data: Buffer.from(wavBytes).toString("base64"), mime_type: "audio/wav" },
              ],
            }),
          };
        } else if (isElevenLabsWire) {
          // Native ElevenLabs ASR (Scribe): multipart model_id + the
          // synthesised probe WAV.
          pingUrl = `${root}/v1/speech-to-text`;
          const form = new FormData();
          form.append("model_id", settings.modelId);
          // ElevenLabs Scribe's documented multipart field is `file`
          // (the runtime ASR adapter sends the same field).
          form.append(
            "file",
            new Blob([synthesisedProbeWav()], { type: "audio/wav" }),
            "probe.wav",
          );
          pingRequest = { method: "POST", headers: { [XI_API_KEY_HEADER]: apiKey }, body: form };
        } else {
          pingUrl = `${root}/audio/transcriptions`;
          const form = new FormData();
          form.append("model", settings.modelId);
          form.append("file", new Blob([synthesisedProbeWav()], { type: "audio/wav" }), "probe.wav");
          pingRequest = { method: "POST", headers, body: form };
        }
      } else if (isAnthropicWire) {
        // Native Anthropic Messages wire (preset or canonical custom host): `x-api-key` + the fixed API
        // version; model, max_tokens and messages match the documented
        // request shape. It has no model-list endpoint — step 1 ran against
        // `GET {base}/models` and a 404/405 there is "when supported".
        pingUrl = `${root}/v1/messages`;
        pingRequest = {
          method: "POST",
          headers: {
            [X_API_KEY_HEADER]: apiKey,
            [ANTHROPIC_VERSION_HEADER_NAME]: ANTHROPIC_API_VERSION,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: settings.modelId,
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
          }),
        };
      } else {
        // LLM/scorer ping. Google resolves to its OpenAI-compatible surface
        // (`/v1beta/openai/...`) — the documented base for OpenAI-shaped
        // calls, where Bearer auth is the documented credential form.
        // Custom rows on Google's canonical host use the same compatibility
        // surface as the Google preset (shared constant, wire-based selector).
        // A custom Google row may already carry the compatibility path in its
        // Base URL; append it only once (mirrors the runtime LLM adapter).
        const openAiRoot =
          isGoogleWire && !root.includes(GOOGLE_OPENAI_COMPAT_PATH)
            ? `${root}${GOOGLE_OPENAI_COMPAT_PATH}`
            : root;
        pingUrl = `${openAiRoot}/chat/completions`;
        pingRequest = {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({
            model: settings.modelId,
            messages: [{ role: "user", content: "ping" }],
            max_tokens: 1,
            stream: false,
          }),
        };
      }
      // One deadline spans the request AND the body read: a provider can
      // return headers promptly and then stall mid-body (PR #14 review).
      const deadline = AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS);
      let pingResponse: Response;
      try {
        pingResponse = await withDeadline(
          fetchImpl(pingUrl, { ...pingRequest, signal: deadline }),
          deadline,
        );
      } catch (error) {
        if (deadline.aborted) throw new ProbeTimeoutError();
        throw error;
      }
      if (!pingResponse.ok) {
        let bodyText: string | undefined;
        try {
          bodyText = (await withDeadline(pingResponse.text(), deadline)).slice(0, 500);
        } catch {
          // A stalled error body must not stall the probe either; the fixed
          // status classification below is enough.
        }
        throw new ProbeHttpError(pingResponse.status, "capability", bodyText);
      }
      // A 2xx with no audio step proves nothing about TTS. Require real audio
      // bytes on the native Gemini wire before reporting the model as valid.
      if (capability === "tts" && usesGoogleTts) {
        let payload: unknown;
        try {
          payload = await withDeadline(pingResponse.json(), deadline);
        } catch {
          if (deadline.aborted) throw new ProbeTimeoutError();
          throw new ProbeHttpError(502, "capability", "The provider returned no audio for the selected voice.");
        }
        if (!googleAudioBytesFrom(payload)) {
          throw new ProbeHttpError(502, "capability", "The provider returned no audio for the selected voice.");
        }
      }

      // For fish-shaped rows, modelsDiscovered stays null:
      // with no model list the ping cannot independently certify the exact
      // model beyond the wire itself, so selectedModelAccepted stays null
      // rather than overclaiming.
      results.push({
        capability,
        status: "validated",
        endpointReachable: true,
        credentialValid: true,
        modelsDiscovered,
        selectedModelAccepted: modelsDiscovered?.includes(settings.modelId) ?? null,
        // An HTTP fallback is only used after the WS probe failed; make the
        // transport switch explicit in the result so it is never silent.
        ...(streamingFallback
          ? {
              detail: `WebSocket probe unavailable (${streamingFallback}); validated over the native HTTP fallback.`,
            }
          : {}),
      });
    } catch (error) {
      let failure = await classifyProbeFailure(error);
      if (
        isAnthropicWire &&
        error instanceof ProbeHttpError &&
        error.stage === "capability" &&
        error.status === 404
      ) {
        // Anthropic's Messages endpoint always exists: a 404 on
        // POST /v1/messages is an unknown/unsupported model, not a missing
        // endpoint (the request had already been authenticated to reach
        // model routing). FR-PROVIDER-006 taxonomy: model_unsupported.
        failure = {
          errorCode: "model_unsupported",
          detail: "The provider rejected the selected model for this capability.",
          endpointReachable: true,
          credentialValid: true,
        };
      }
      results.push({
        capability,
        status: "failed",
        endpointReachable: failure.endpointReachable,
        credentialValid: failure.credentialValid,
        modelsDiscovered: null,
        selectedModelAccepted: null,
        errorCode: failure.errorCode,
        detail: streamingFallback
          ? `WebSocket probe unavailable (${streamingFallback}); HTTP fallback: ${failure.detail}`
          : failure.detail,
      });
    }
  }

  const allValidated = results.length > 0 && results.every((result) => result.status === "validated");
  const anyFailed = results.some((result) => result.status === "failed");
  // Row-level validity requires every capability on the row to be validated:
  // a realtime success alone must not mark an untested LLM route as valid.
  const nextStatus: "unvalidated" | "valid" | "invalid" = allValidated
    ? "valid"
    : anyFailed
      ? "invalid"
      : "unvalidated";
  const disable = anyFailed;
  // A skipped-only probe verifies nothing: leave the stored status untouched.
  if (nextStatus !== "unvalidated" || disable) {
    try {
      await save(
        row.userProviderConfigurationId,
        nextStatus === "valid" ? "valid" : "invalid",
        disable,
        configurationVersion,
      );
    } catch {
      throw new ProviderConfigError(
        "probe_failed",
        "This configuration changed while it was being tested. Test the current configuration again.",
      );
    }
    // Only after the write committed: a failed write must leave the cache as
    // it was (the database still holds the old status). Invalidation also
    // covers the disable path, so a cached route cannot outlive a failed probe.
    try {
      await invalidateCache(userId);
    } catch {
      // The cache is optional; a failed invalidation must not fail the probe.
    }
  }
  return {
    userProviderConfigurationId: row.userProviderConfigurationId,
    providerName: row.providerName,
    credentialStatus: nextStatus,
    capabilities: results,
  };
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

/**
 * A minimal valid PCM WAV (44-byte RIFF header + silent samples) used purely
 * as an ASR connectivity ping. Never derived from real interview or
 * microphone audio. ElevenLabs Scribe requires at least 100 ms of audio, so
 * keep the synthetic clip comfortably above that floor.
 */
function synthesisedProbeWav(): ArrayBuffer {
  // 8 kHz × 8-bit mono: 800 samples = 100 ms; use 200 ms to clear the limit.
  const sampleCount = 1600;
  const dataLength = sampleCount;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeText = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, 8000, true); // sample rate
  view.setUint32(28, 8000, true); // byte rate
  view.setUint16(32, 1, true); // block align
  view.setUint16(34, 8, true); // bits per sample
  writeText(36, "data");
  view.setUint32(40, dataLength, true);
  for (let index = 0; index < sampleCount; index++) {
    view.setUint8(44 + index, 128); // silence
  }
  return buffer;
}

/**
 * Model-list discovery (FR-PROVIDER-009): retrieves the provider's model IDs
 * for a configuration "when supported" — a missing list endpoint (404/405) is
 * reported as `models: null`, not a failure. Results are cached in memory per
 * configuration identity; the cache is injectable only via the TTL and clock,
 * keeping the shared map process-local.
 */
export interface DiscoveryDeps {
  load?: (userId: string, configurationId: string) => Promise<UserProviderConfiguration | null>;
  fetchImpl?: typeof fetch;
  /** TTL seconds for in-memory model lists (default 60; flagged for review). */
  cacheTtlSeconds?: number;
  now?: () => number;
  /** Cache map (default: a process-local map keyed per configuration). */
  cache?: Map<string, ModelListCacheEntry>;
}

export interface ModelListCacheEntry {
  models: string[] | null;
  expiresAt: number;
}

const DEFAULT_MODEL_LIST_TTL_SECONDS = 60;

export type DiscoveryResult =
  | { ok: true; models: string[] | null; source: "provider" | "cache" }
  | { ok: false; errorCode: ProbeErrorCode; detail: string };

/** Process-lifetime cache; entries expire by TTL and stay keyed per config. */
const MODEL_LIST_CACHE = new Map<string, ModelListCacheEntry>();

/**
 * Shared list-models wire (FR-PROVIDER-009). Presets with a registered
 * override (PRESET_MODEL_LIST_WIRES) speak their documented list endpoint
 * and envelope; everything else speaks the OpenAI shape
 * (`GET {base}/models`, Bearer credential). Returns the discovered IDs,
 * `null` when the provider has no list endpoint (404/405 — "when
 * supported"), and throws ProbeHttpError for any other HTTP failure so the
 * caller classifies it in the probe error taxonomy.
 */
async function fetchModelList(
  normalizedBaseUrl: string,
  apiKey: string,
  presetName: string | null,
  fetchImpl: typeof fetch,
): Promise<string[] | null> {
  const root = stripTrailingSlash(normalizedBaseUrl);
  const wire = presetName ? PRESET_MODEL_LIST_WIRES[presetName] : undefined;
  // One deadline spans headers AND body for the whole discovery (all pages):
  // discovery runs before the capability ping, so a provider that sends
  // headers promptly and then stalls on JSON must not hang the probe.
  const deadline = AbortSignal.timeout(HTTP_PROBE_TIMEOUT_MS);
  const listFetch = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await withDeadline(fetchImpl(url, { ...init, signal: deadline }), deadline);
    } catch (error) {
      if (deadline.aborted) throw new ProbeTimeoutError();
      throw error;
    }
  };
  const readBody = async <T>(response: Response): Promise<T> => {
    try {
      return await withDeadline(response.json() as Promise<T>, deadline);
    } catch (error) {
      if (deadline.aborted) throw new ProbeTimeoutError();
      throw error;
    }
  };
  // Error bodies are advisory: the HTTP status alone drives the taxonomy, so
  // a stalled error body must not replace the classification with a timeout.
  const readErrorText = (response: Response): Promise<string | undefined> =>
    withDeadline(response.text(), deadline).catch(() => undefined);

  if (wire && wire.format === "elevenlabs") {
    // ElevenLabs lists models at GET /v1/models with xi-api-key; the response
    // is a bare array of objects carrying `model_id` (documented API).
    const response = await listFetch(`${root}${wire.path}`, {
      headers: { "xi-api-key": apiKey },
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) return null;
      throw new ProbeHttpError(
        response.status,
        "models",
        (await readErrorText(response))?.slice(0, 500),
      );
    }
    const body = await readBody<Array<{ model_id?: string }>>(response);
    return Array.isArray(body)
      ? body.map((entry) => String(entry.model_id ?? "")).filter((id) => id.length > 0)
      : null;
  }

  if (wire && wire.format === "google-v1beta") {
    // A custom row may already point at the OpenAI-compatible base; the native
    // `/v1beta/models` wire must not be appended underneath that path.
    const listRoot = root.endsWith(GOOGLE_OPENAI_COMPAT_PATH)
      ? root.slice(0, -GOOGLE_OPENAI_COMPAT_PATH.length)
      : root;
    // Google Generative Language API: resource names arrive as
    // "models/{model_id}" and are stripped to the bare model_id the
    // catalogue stores. nextPageToken is followed, bounded defensively.
    const collected: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page += 1) {
      const pageUrl = pageToken
        ? `${listRoot}${wire.path}?pageToken=${encodeURIComponent(pageToken)}`
        : `${listRoot}${wire.path}`;
      const response = await listFetch(pageUrl, {
        headers: { [X_GOOG_API_KEY_HEADER]: apiKey },
      });
      if (!response.ok) {
        if (response.status === 404 || response.status === 405) return null;
        throw new ProbeHttpError(
          response.status,
          "models",
          (await readErrorText(response))?.slice(0, 500),
        );
      }
      const body = await readBody<{
        models?: Array<{ name?: string }>;
        nextPageToken?: string;
      }>(response);
      for (const entry of Array.isArray(body.models) ? body.models : []) {
        const modelId = String(entry.name ?? "").replace(/^models\//, "");
        if (modelId.length > 0) collected.push(modelId);
      }
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return collected;
  }

  const response = await listFetch(`${root}/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (response.ok) {
    const body = await readBody<{ data?: Array<{ id?: string }> }>(response);
    return Array.isArray(body.data)
      ? body.data.map((entry) => String(entry.id ?? "")).filter((id) => id.length > 0)
      : null;
  }
  if (response.status === 404 || response.status === 405) {
    // "When supported": a missing list endpoint is not a failure.
    return null;
  }
  throw new ProbeHttpError(
    response.status,
    "models",
    (await readErrorText(response))?.slice(0, 500),
  );
}

export async function discoverProviderModels(
  userId: string,
  configurationId: string,
  deps: DiscoveryDeps = {},
): Promise<DiscoveryResult> {
  const load = deps.load ?? loadStoredRow;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const ttlSeconds = deps.cacheTtlSeconds ?? DEFAULT_MODEL_LIST_TTL_SECONDS;
  const cache = deps.cache ?? MODEL_LIST_CACHE;

  const row = await load(userId, configurationId);
  if (!row) {
    throw new ProviderConfigError("not_found", "Provider configuration not found.");
  }

  let baseUrl: string | null = row.baseUrl;
  if (row.providerType === "preset") {
    // Preset rows store no Base URL of their own; resolve the registry
    // default exactly like the probe does, so preset rows are discoverable.
    baseUrl = getPresetAdapter(row.providerName)?.defaultBaseUrl ?? null;
  }

  const cacheKey = `${row.userProviderConfigurationId}|${baseUrl ?? ""}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > now()) {
    return { ok: true, models: cached.models, source: "cache" };
  }

  const urlDecision = evaluateBaseUrl(baseUrl ?? "");
  if (!urlDecision.ok) {
    return {
      ok: false,
      errorCode: "network_unreachable",
      detail: "The configured Base URL is not a usable endpoint.",
    };
  }

  let apiKey: string;
  try {
    apiKey = decryptApiKey(new TextDecoder().decode(row.encryptedApiKey!));
  } catch (error) {
    if (error instanceof ProviderCryptoError) {
      return {
        ok: false,
        errorCode: "authentication_failed",
        detail: "The stored credential could not be decrypted; re-save the configuration.",
      };
    }
    throw error;
  }

  try {
    const models = await fetchModelList(
      urlDecision.normalizedUrl,
      apiKey,
      row.providerType === "preset" ? row.providerName : null,
      fetchImpl,
    );
    cache.set(cacheKey, { models, expiresAt: now() + ttlSeconds * 1000 });
    return { ok: true, models, source: "provider" };
  } catch (error) {
    // Provider connectivity problems surface in the probe error taxonomy, not
    // as an unhandled exception (FR-PROVIDER-006).
    const failure = await classifyProbeFailure(error);
    return { ok: false, errorCode: failure.errorCode, detail: failure.detail };
  }
}

export interface CandidateDiscoveryInput {
  providerType: "preset" | "custom";
  providerName: string;
  /** Required for custom targets; presets always use their registry URL. */
  baseUrl?: string;
  apiKey: string;
}

/**
 * Transient model discovery for pre-create pickers (FR-PROVIDER-009; owner
 * directive 2026-11-16: model setup lists models from the provider's
 * list-models API instead of asking for manual IDs). The target is
 * validated, but nothing is persisted: the credential from the request body
 * is used once for this outbound list call and never stored, cached or
 * logged (write-only credentials, ADR-0005). Target validation failures
 * throw ProviderConfigError (the route maps them to the error envelope);
 * wire failures return the probe taxonomy as a DiscoveryResult.
 */
export async function discoverCandidateModels(
  input: CandidateDiscoveryInput,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<DiscoveryResult> {
  const { normalizedBaseUrl } = validateProviderTarget(input);
  const baseUrl =
    input.providerType === "preset"
      ? getPresetAdapter(input.providerName)?.defaultBaseUrl ?? null
      : normalizedBaseUrl;

  const urlDecision = evaluateBaseUrl(baseUrl ?? "");
  if (!urlDecision.ok) {
    return {
      ok: false,
      errorCode: "network_unreachable",
      detail: "The configured Base URL is not a usable endpoint.",
    };
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  try {
    const models = await fetchModelList(
      urlDecision.normalizedUrl,
      input.apiKey,
      input.providerType === "preset" ? input.providerName : null,
      fetchImpl,
    );
    return { ok: true, models, source: "provider" };
  } catch (error) {
    const failure = await classifyProbeFailure(error);
    return { ok: false, errorCode: failure.errorCode, detail: failure.detail };
  }
}
