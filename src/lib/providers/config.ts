import { z } from "zod";
import { Prisma, type UserProviderConfiguration } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { decryptApiKey, encryptApiKey } from "./encryption";
// Admin-fixed realtime model IDs are enforced on create and on PATCH (runtime batch).
import { applyRealtimeModelRules } from "./realtime-models";
import {
  CAPABILITIES,
  getPresetAdapter,
  GOOGLE_TTS_MODEL_IDS,
  PRESET_ADAPTERS,
  type Capability,
} from "./registry";
import type { ProviderRoute } from "./provider-route";
import { evaluateBaseUrl } from "./ssrf";
import {
  invalidateProviderCache,
  readCachedRoute,
  readCachedRuntimeMode,
  readProviderCacheGeneration,
  routeSelector,
  storeCachedRoute,
} from "./route-cache";

/**
 * Provider configuration service (approved component → module home,
 * docs/ARCHITECTURE.md §3). A row holds one provider's credentials plus the
 * JSONB `capabilities_json` map of the capabilities it serves. The same
 * provider may have one row per capability (e.g. Google for ASR and Google
 * for LLM); a duplicate is only rejected when the SAME capability would be
 * served twice. Runtime exclusivity (realtime vs custom) is high-level only.
 * When names repeat, callers pin the exact row with its configuration id.
 *
 * Write-only credentials (FR-PROVIDER, ADR-0005): the API key is encrypted on
 * save and never read back through this module's output types. The ONLY
 * decryption point is resolveForOutboundCall(), for use immediately before an
 * outbound server call — plaintext is never cached, logged or returned to a
 * client.
 */

const PROVIDER_NAME_MAX = 120; // user_provider_configuration.provider_name VARCHAR(120)
const BASE_URL_MAX = 2048; // user_provider_configuration.base_url VARCHAR(2048)
const MODEL_ID_MAX = 200;
const VOICE_ID_MAX = 200;
const API_KEY_MAX = 4096;

export const PROVIDER_TYPES = ["preset", "custom"] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];

export const CREDENTIAL_STATUSES = ["unvalidated", "valid", "invalid"] as const;
export type CredentialStatus = (typeof CREDENTIAL_STATUSES)[number];

/** Per-capability settings stored under capabilities_json. */
export const capabilitySettingsSchema = z.object({
  /** Exact provider model ID as selected by the user — never substituted. */
  modelId: z
    .string()
    .trim()
    .min(1, "model_id is required.")
    .max(MODEL_ID_MAX, `model_id must be at most ${MODEL_ID_MAX} characters.`),
  /**
   * Optional provider voice id (FR-PROVIDER-004). Stored WITH the capability
   * it belongs to; omitting it means "provider default" and keeps every
   * existing row valid. Never a display name and never substituted.
   */
  voiceId: z
    .string()
    .trim()
    .min(1)
    .max(VOICE_ID_MAX, `voice_id must be at most ${VOICE_ID_MAX} characters.`)
    .optional(),
});

/** Capability → settings map; at least one capability must be configured. */
export const capabilitiesJsonSchema = z
  .partialRecord(z.enum(CAPABILITIES), capabilitySettingsSchema)
  .refine(
    (value) => Object.keys(value).length >= 1,
    "Configure at least one capability (asr, llm, tts, scorer or realtime).",
  );

export type CapabilitiesJson = z.infer<typeof capabilitiesJsonSchema>;

export const providerConfigInputSchema = z
  .object({
    providerType: z.enum(PROVIDER_TYPES),
    providerName: z
      .string()
      .trim()
      .min(1, "Provider name is required.")
      .max(PROVIDER_NAME_MAX),
    baseUrl: z.string().trim().max(BASE_URL_MAX).optional(),
    apiKey: z.string().trim().min(1).max(API_KEY_MAX).optional(),
    capabilities: capabilitiesJsonSchema,
  })
  .strict();

export type ProviderConfigInput = z.infer<typeof providerConfigInputSchema>;

export const providerConfigPatchSchema = z
  .object({
    baseUrl: z.string().trim().max(BASE_URL_MAX).optional(),
    apiKey: z.string().trim().min(1).max(API_KEY_MAX).optional(),
    capabilities: capabilitiesJsonSchema.optional(),
    isEnabled: z.boolean().optional(),
    /** Version read by the client; stale writes conflict instead of overwriting. */
    configurationVersion: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ProviderConfigPatch = z.infer<typeof providerConfigPatchSchema>;

export type ProviderConfigErrorCode =
  | "not_found"
  | "config_exists"
  | "config_ambiguous"
  | "config_conflict"
  | "missing_credential"
  | "invalid_base_url"
  | "capability_not_supported"
  | "unknown_preset"
  | "reserved_preset_name"
  | "probe_failed"
  | "invalid_input";

export class ProviderConfigError extends Error {
  readonly code: ProviderConfigErrorCode;

  constructor(code: ProviderConfigErrorCode, message: string) {
    super(message);
    this.name = "ProviderConfigError";
    this.code = code;
  }
}

/**
 * Credential-free view of a configuration row. Deliberately does not include
 * encrypted_api_key / encryption_key_version — those fields must never leave
 * the service (write-only invariant, R-06).
 */
export interface ProviderConfigSummary {
  userProviderConfigurationId: string;
  providerType: ProviderType;
  providerName: string;
  /** Stored (normalised) URL for custom rows; null for presets. */
  baseUrl: string | null;
  capabilities: CapabilitiesJson;
  credentialStatus: CredentialStatus;
  isEnabled: boolean;
  /**
   * Capabilities the server's outbound resolver would route to this row right
   * now. Supplied by the service so the configurator never re-implements the
   * resolver's dedicated-row / validity / mode rules in the browser.
   */
  resolvedFor: Capability[];
  configurationVersion: number;
  updatedAt: string;
}

/**
 * Shared identity/URL validation for a provider target, independent of any
 * capability set (pure — unit-testable). Used by create/update AND by
 * transient model discovery before a row exists: preset names must exist in
 * the registry and may not carry their own Base URL; custom endpoints must
 * not shadow a preset name (user-supplied names are labels, never executable
 * identity) and must carry an SSRF-validated Base URL. Returns the
 * normalised Base URL for custom rows.
 */
export function validateProviderTarget(
  input: Pick<ProviderConfigInput, "providerType" | "providerName" | "baseUrl">,
): { normalizedBaseUrl: string | null } {
  if (input.providerType === "preset") {
    const preset = getPresetAdapter(input.providerName);
    if (!preset) {
      throw new ProviderConfigError(
        "unknown_preset",
        "Unknown preset provider. Pick one of the available presets.",
      );
    }
    if (input.baseUrl !== undefined) {
      throw new ProviderConfigError(
        "invalid_input",
        "Preset providers use their documented Base URL; leave it empty.",
      );
    }
    return { normalizedBaseUrl: null };
  }

  // Custom OpenAI-compatible endpoint. A user label is case-insensitively
  // reserved: "ElevenLabs" must not shadow the preset just because the exact
  // key is lowercase (runtime dispatch would otherwise treat it as a preset).
  if (
    PRESET_ADAPTERS.some(
      (preset) => preset.providerName.toLowerCase() === input.providerName.trim().toLowerCase(),
    )
  ) {
    throw new ProviderConfigError(
      "reserved_preset_name",
      "This name is reserved by a preset provider; choose a different name for a custom endpoint.",
    );
  }
  if (input.baseUrl === undefined || input.baseUrl === "") {
    throw new ProviderConfigError(
      "invalid_input",
      "A custom endpoint requires a Base URL.",
    );
  }
  const decision = evaluateBaseUrl(input.baseUrl);
  if (!decision.ok) {
    throw new ProviderConfigError(
      "invalid_base_url",
      `Base URL rejected (${decision.reason}).`,
    );
  }
  return { normalizedBaseUrl: decision.normalizedUrl };
}

/**
 * Full rule validation for create and update: target validation above, then
 * the capability check — a preset only serves capabilities it declares.
 */
export function validateProviderRules(
  input: Pick<ProviderConfigInput, "providerType" | "providerName" | "baseUrl" | "capabilities">,
): { normalizedBaseUrl: string | null } {
  const { normalizedBaseUrl } = validateProviderTarget(input);
  if (input.providerType === "preset") {
    const preset = getPresetAdapter(input.providerName)!;
    for (const capability of Object.keys(input.capabilities)) {
      // Google TTS speaks the native Interactions wire, but only for the two
      // approved Gemini TTS models. Reject any other id here rather than save
      // a configuration the runtime and probe would reject on every answer.
      const settings = input.capabilities[capability as Capability]!;
      const googleTtsUnsupported =
        input.providerName === "google" &&
        capability === "tts" &&
        !GOOGLE_TTS_MODEL_IDS.has(settings.modelId);
      if (googleTtsUnsupported || !preset.capabilities.includes(capability as Capability)) {
        throw new ProviderConfigError(
          "capability_not_supported",
          googleTtsUnsupported
            ? "This Google TTS model is not supported. Choose an approved Gemini TTS model."
            : `Preset "${preset.displayName}" does not support the ${capability} capability.`,
        );
      }
    }
  }
  return { normalizedBaseUrl };
}

function parseUserId(userId: string): string {
  const parsed = z.uuid().parse(userId);
  if (!parsed) {
    throw new ProviderConfigError("invalid_input", "A valid user is required.");
  }
  return parsed;
}

/**
 * Enablement gate (FR-PROVIDER-006): a failed capability probe marks the
 * stored credential invalid, and a failed test must prevent enabling the
 * capability. Disabling is always allowed; `valid`/`unvalidated` rows may be
 * enabled (the probe is what turns unvalidated into valid).
 */
export function assertEnablementAllowed(
  credentialStatus: "unvalidated" | "valid" | "invalid",
  isEnabled: boolean,
): void {
  if (isEnabled && credentialStatus === "invalid") {
    throw new ProviderConfigError(
      "probe_failed",
      "Fix the failing capability test (re-run the probe) before enabling this configuration.",
    );
  }
}

/** Stable JSON string for comparing JSONB payloads regardless of key order. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

const CONFIG_SELECT = {
  userProviderConfigurationId: true,
  userId: false,
  providerType: true,
  providerName: true,
  baseUrl: true,
  capabilitiesJson: true,
  credentialStatus: true,
  isEnabled: true,
  configurationVersion: true,
  updatedAt: true,
} satisfies Partial<Record<keyof UserProviderConfiguration, boolean>>;

type SelectedConfig = {
  userProviderConfigurationId: string;
  providerType: string;
  providerName: string;
  baseUrl: string | null;
  capabilitiesJson: unknown;
  credentialStatus: string;
  isEnabled: boolean;
  configurationVersion: number;
  updatedAt: Date;
};

function toSummary(row: SelectedConfig): ProviderConfigSummary {
  return {
    userProviderConfigurationId: row.userProviderConfigurationId,
    providerType: row.providerType as ProviderType,
    providerName: row.providerName,
    baseUrl: row.baseUrl,
    capabilities: capabilitiesJsonSchema.parse(row.capabilitiesJson),
    credentialStatus: row.credentialStatus as CredentialStatus,
    isEnabled: row.isEnabled,
    // Filled in by withResolvedFor() before a summary leaves the service.
    resolvedFor: [],
    configurationVersion: row.configurationVersion,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Only `undefined` means "no id restriction": an empty string is a supplied
 * value and must be rejected, not silently treated as omitted. Validating here
 * keeps every filter/PATCH/probe/DELETE path from bypassing the id restriction
 * or leaking a database error as a 500.
 */
function parseOptionalConfigId(configId?: string): string | undefined {
  if (configId === undefined) return undefined;
  return z.uuid().parse(configId);
}

/**
 * Looks up a row by provider name. When several rows share a name (the same
 * provider may serve several capabilities), configId pins the exact row;
 * otherwise the first row is used for backwards-compatible callers.
 */
/**
 * Serializes the check-then-write for same-name capability exclusivity. A
 * serializable snapshot makes a concurrent conflicting write fail with P2034;
 * bounded retries let the loser re-read and either accept the winner or return
 * config_exists. No lock is held across an await outside the transaction.
 */
async function withSerializableRetry<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await db.$transaction(work, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (error) {
      const conflict =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
      if (!conflict || attempt >= 2) throw error;
    }
  }
}

async function findOwnedConfig(userId: string, providerName: string, configId?: string) {
  const id = parseOptionalConfigId(configId);
  return db.userProviderConfiguration.findFirst({
    where: {
      userId,
      providerName,
      ...(id !== undefined ? { userProviderConfigurationId: id } : {}),
    },
  });
}

/**
 * Internal accessor for sibling provider modules (the capability probe and
 * model discovery) that need the raw row, including the encrypted key. The
 * return type carries write-only credential material: it must never be
 * serialised into a client response or a log.
 */
export async function findOwnedConfigRow(
  userId: string,
  providerName: string,
  configId?: string,
) {
  return findOwnedConfig(userId, providerName, configId);
}

/* --------------------------- runtime mode ----------------------------------- */

export const RUNTIME_MODES = ["realtime", "custom"] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];

/** The explicitly chosen runtime; null means a legacy account with no choice yet. */
export async function getActiveRuntimeMode(userId: string): Promise<RuntimeMode | null> {
  const parsedUser = parseUserId(userId);
  const account = await db.userAccount.findUnique({
    where: { userId: parsedUser },
    select: { activeRuntimeMode: true },
  });
  const mode = account?.activeRuntimeMode;
  return mode === "realtime" || mode === "custom" ? mode : null;
}

/**
 * Switching modes never deletes or rewrites saved configurations: it only
 * records which runtime is active. Rows of the other mode stay in the
 * database and are simply ignored for the duration of that mode.
 */
export async function setActiveRuntimeMode(
  userId: string,
  mode: RuntimeMode,
): Promise<void> {
  const parsedUser = parseUserId(userId);
  // Use the same account row lock as capability activation and mode inference,
  // so a mode switch cannot interleave with a locked coverage/read decision.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT user_id FROM user_account WHERE user_id = ${parsedUser}::uuid FOR UPDATE`;
    await tx.userAccount.update({
      where: { userId: parsedUser },
      data: { activeRuntimeMode: mode },
    });
  });
  await invalidateProviderCache(parsedUser);
}

/**
 * Creates a configuration row for the caller. An API key is mandatory on
 * create (BYOK everywhere, preset or custom); the credential starts
 * `unvalidated` and is proven by the capability probe (TT-20 probing half).
 */
export async function createProviderConfiguration(
  userId: string,
  input: unknown,
): Promise<ProviderConfigSummary> {
  const parsedUser = parseUserId(userId);

  let parsed: ProviderConfigInput;
  try {
    parsed = providerConfigInputSchema.parse(input);
  } catch (error) {
    throw new ProviderConfigError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid provider configuration.",
    );
  }
  const { normalizedBaseUrl } = validateProviderRules(parsed);

  // Kept from the runtime batch: realtime model IDs are admin-fixed on every
  // write for PRE-CONFIGURED presets (a PATCH must not smuggle in an arbitrary
  // model either). Custom OpenAI-compatible rows keep their exact chosen ID.
  let capabilities = parsed.capabilities;
  if (parsed.providerType === "preset") {
    try {
      capabilities = applyRealtimeModelRules(parsed.capabilities, parsed.providerName);
    } catch {
      throw new ProviderConfigError(
        "invalid_input",
        "This realtime provider is not available for configuration.",
      );
    }
  }
  if (!parsed.apiKey) {
    throw new ProviderConfigError(
      "missing_credential",
      "An API key is required when creating a provider configuration.",
    );
  }

  // Legacy accounts get their first runtime inferred from the row they add,
  // but the inference must be committed with that row: a failed insert must
  // not strand the account in a mode with no usable configuration. Confirm the
  // account exists before this path so a zero-row update cannot be mistaken
  // for a successful inference.
  const account = await db.userAccount.findUnique({
    where: { userId: parsedUser },
    select: { userId: true },
  });
  if (!account) throw new ProviderConfigError("not_found", "Account not found.");
  // Scoring gates reports, not an interview runtime: a scorer-only row must
  // neither infer `custom` nor hide an existing realtime row. Only the first
  // interview-capable configuration infers a mode.
  const interviewCapability = (["realtime", "llm", "asr", "tts"] as const).some(
    (capability) => capability in capabilities,
  );
  const inferredMode: RuntimeMode | null = interviewCapability
    ? capabilities.realtime
      ? "realtime"
      : "custom"
    : null;
  const { envelope, encryptionKeyVersion } = encryptApiKey(parsed.apiKey);

  const created = await withSerializableRetry(async (tx) => {
    // Same account lock as explicit mode switches and capability activation.
    await tx.$queryRaw`SELECT user_id FROM user_account WHERE user_id = ${parsedUser}::uuid FOR UPDATE`;
    // Atomic conditional write: infer the mode only while the account still
    // has none. A concurrent explicit choice between the check and here wins.
    if (inferredMode) {
      await tx.userAccount.updateMany({
        where: { userId: parsedUser, activeRuntimeMode: null },
        data: { activeRuntimeMode: inferredMode },
      });
    }

    // Runtime exclusivity is high-level only (realtime vs custom). The same
    // provider may be configured again for a DIFFERENT capability; only a row
    // already serving one of the requested capabilities is a duplicate.
    const existingRows = await tx.userProviderConfiguration.findMany({
      where: { userId: parsedUser, providerName: parsed.providerName },
      select: { capabilitiesJson: true },
    });
    const duplicate = existingRows.some((row) => {
      const served = capabilitiesJsonSchema.parse(row.capabilitiesJson);
      return Object.keys(capabilities).some((capability) => capability in served);
    });
    if (duplicate) {
      throw new ProviderConfigError(
        "config_exists",
        `"${parsed.providerName}" is already configured for this capability. Update that configuration instead.`,
      );
    }

    return tx.userProviderConfiguration.create({
      data: {
        userId: parsedUser,
        providerType: parsed.providerType,
        providerName: parsed.providerName,
        baseUrl: normalizedBaseUrl,
        // TextEncoder (not Buffer.from): the generated Bytes type is
        // Uint8Array, and driver adapters deliver/expect raw byte views.
        encryptedApiKey: new TextEncoder().encode(envelope),
        encryptionKeyVersion,
        capabilitiesJson: capabilities,
        credentialStatus: "unvalidated",
      },
    });
  });
  await invalidateProviderCache(parsedUser);
  return resolvedSummary(parsedUser, toSummary(created));
}

/**
 * Updates an owned configuration. A new apiKey re-encrypts under the active
 * key version; any material change (Base URL, key, capability settings)
 * resets credential_status to `unvalidated` — approved rule: retest on
 * configuration change. An isEnabled toggle alone never invalidates the
 * credential.
 */
export async function updateProviderConfiguration(
  userId: string,
  providerName: string,
  patch: unknown,
  configId?: string,
): Promise<ProviderConfigSummary> {
  const parsedUser = parseUserId(userId);

  let parsed: ProviderConfigPatch;
  try {
    parsed = providerConfigPatchSchema.parse(patch);
  } catch (error) {
    throw new ProviderConfigError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid provider configuration patch.",
    );
  }

  const row = await findOwnedConfig(parsedUser, providerName, configId);
  if (!row) {
    throw new ProviderConfigError("not_found", "Provider configuration not found.");
  }

  const currentCapabilities = capabilitiesJsonSchema.parse(row.capabilitiesJson);
  const data: {
    baseUrl?: string | null;
    // runtime.Bytes is ReturnType<Uint8Array["slice"]> = Uint8Array<ArrayBuffer>.
    encryptedApiKey?: Uint8Array<ArrayBuffer>;
    encryptionKeyVersion?: string;
    capabilitiesJson?: CapabilitiesJson;
    credentialStatus?: CredentialStatus;
    isEnabled?: boolean;
    configurationVersion: { increment: number };
  } = {
    configurationVersion: { increment: 1 },
  };

  let materialChange = false;

  if (parsed.capabilities !== undefined) {
    const nextType = row.providerType as ProviderType;
    // Admin-fixed realtime models apply on EVERY write to PRE-CONFIGURED
    // presets; custom rows keep their exact model id.
    let capabilities: CapabilitiesJson = parsed.capabilities;
    if (nextType === "preset") {
      try {
        capabilities = applyRealtimeModelRules(
          parsed.capabilities,
          row.providerName,
        ) as CapabilitiesJson;
      } catch {
        throw new ProviderConfigError(
          "invalid_input",
          "This realtime provider is not available for configuration.",
        );
      }
    }
    const rules = validateProviderRules({
      providerType: nextType,
      providerName: row.providerName,
      baseUrl: nextType === "custom" ? (parsed.baseUrl ?? row.baseUrl ?? undefined) : undefined,
      capabilities,
    });
    if (nextType === "custom" && parsed.baseUrl !== undefined) {
      data.baseUrl = rules.normalizedBaseUrl;
    }
    if (stableStringify(currentCapabilities) !== stableStringify(capabilities)) {
      // The sibling check is performed atomically with the write below.
      data.capabilitiesJson = capabilities;
      materialChange = true;
    }
  } else if (parsed.baseUrl !== undefined) {
    // Base URL change without touching capabilities.
    if (row.providerType !== "custom") {
      throw new ProviderConfigError(
        "invalid_input",
        "Preset providers use their documented Base URL; leave it empty.",
      );
    }
    const decision = evaluateBaseUrl(parsed.baseUrl);
    if (!decision.ok) {
      throw new ProviderConfigError(
        "invalid_base_url",
        `Base URL rejected (${decision.reason}).`,
      );
    }
    if (decision.normalizedUrl !== row.baseUrl) {
      data.baseUrl = decision.normalizedUrl;
      materialChange = true;
    }
  }

  if (parsed.apiKey !== undefined) {
    const { envelope, encryptionKeyVersion } = encryptApiKey(parsed.apiKey);
    data.encryptedApiKey = new TextEncoder().encode(envelope);
    data.encryptionKeyVersion = encryptionKeyVersion;
    materialChange = true;
  }

  if (materialChange) {
    data.credentialStatus = "unvalidated";
  }

  // Enablement gate (FR-PROVIDER-006) runs on the EFFECTIVE status: a patch
  // that also fixes the credential (material change) resets the status to
  // unvalidated, so a previously failed probe no longer blocks enabling.
  const effectiveStatus = materialChange
    ? ("unvalidated" as const)
    : (row.credentialStatus as "unvalidated" | "valid" | "invalid");
  if (parsed.isEnabled !== undefined && parsed.isEnabled !== row.isEnabled) {
    assertEnablementAllowed(effectiveStatus, parsed.isEnabled);
    data.isEnabled = parsed.isEnabled;
  }

  const updated = await withSerializableRetry(async (tx) => {
    if (data.capabilitiesJson !== undefined) {
      // Same invariant as creation, checked inside the same serializable
      // transaction as the write: a concurrent conflicting PATCH must lose
      // with config_exists rather than create a duplicate capability route.
      const siblings = await tx.userProviderConfiguration.findMany({
        where: {
          userId: parsedUser,
          providerName: row.providerName,
          NOT: { userProviderConfigurationId: row.userProviderConfigurationId },
        },
        select: { capabilitiesJson: true },
      });
      const overlap = siblings.some((sibling) => {
        const served = capabilitiesJsonSchema.parse(sibling.capabilitiesJson);
        return Object.keys(data.capabilitiesJson!).some((capability) => capability in served);
      });
      if (overlap) {
        throw new ProviderConfigError(
          "config_exists",
          `"${row.providerName}" is already configured for one of these capabilities. Update that configuration instead.`,
        );
      }
    }
    if (parsed.configurationVersion !== undefined) {
      // Conditional on the version the client read: a concurrent write that
      // bumped the version makes this update match zero rows, so we fail with
      // a conflict and the UI can re-read instead of overwriting it.
      const claim = await tx.userProviderConfiguration.updateMany({
        where: {
          userProviderConfigurationId: row.userProviderConfigurationId,
          configurationVersion: parsed.configurationVersion,
        },
        data,
      });
      if (claim.count === 0) {
        throw new ProviderConfigError(
          "config_conflict",
          "This configuration changed while it was being edited. Reload and try again.",
        );
      }
      return tx.userProviderConfiguration.findFirstOrThrow({
        where: { userProviderConfigurationId: row.userProviderConfigurationId },
        select: CONFIG_SELECT,
      });
    }
    return tx.userProviderConfiguration.update({
      where: { userProviderConfigurationId: row.userProviderConfigurationId },
      data,
      select: CONFIG_SELECT,
    });
  });
  await invalidateProviderCache(parsedUser);
  return resolvedSummary(parsedUser, toSummary(updated));
}

/**
 * Shared selection rule for the outbound route and the credential-free UI
 * indicator. `rows` must already be enabled and ordered newest first. A row
 * dedicated to just this capability takes precedence, but only when it is
 * usable: realtime is valid-only, and custom mode requires a VALID credential
 * for every interview capability, so a dedicated row with a failed or never
 * validated credential must not hide a working mixed row. Both rules filter
 * BEFORE the dedicated pool is built, which keeps outbound routing, readiness
 * and the indicator in agreement. Scorer gates
 * reports rather than an interview call, so it keeps its mode-independent
 * resolution. Within the pool a validated row wins, then (where the pool is
 * not valid-only) the newest row.
 *
 * `requireValidated` forces the valid-only filter regardless of active mode.
 * Composed capability lookups (typed-turn LLM, typed-turn/stream/opening TTS)
 * pass it together with `activeMode: null`, because "ignore the session mode"
 * must never degrade into "accept an unvalidated credential": the selected
 * runtime decides which pipeline runs, but the composed provider must be
 * proven, with no silent substitution.
 */
export type SelectionCandidate = {
  userProviderConfigurationId: string;
  capabilitiesJson: unknown;
  credentialStatus: string;
};

export function pickServingRow<T extends SelectionCandidate>(
  rows: T[],
  capability: Capability,
  activeMode: RuntimeMode | null,
  options: { requireValidated?: boolean } = {},
): T | null {
  const serving = rows.filter((candidate) => {
    const caps = capabilitiesJsonSchema.parse(candidate.capabilitiesJson);
    if (!(capability in caps)) return false;
    // Scoring gates reports, not an interview runtime, so its configured row
    // stays resolvable in either mode.
    if (capability === "scorer") return true;
    // A realtime route is only usable in realtime mode. A mixed row still
    // serves its custom routes below; it is never a realtime route in custom.
    if (capability === "realtime") return activeMode !== "custom" && Boolean(caps.realtime);
    if (activeMode === "realtime") return Boolean(caps.realtime);
    if (activeMode === "custom") {
      // A mixed row still serves its non-realtime routes in custom mode.
      return !caps.realtime || Object.keys(caps).some((key) => key !== "realtime");
    }
    return true;
  });
  // Filter the invalid/unvalidated rows BEFORE the dedicated pool is built so
  // a broken dedicated row cannot shadow a validated mixed row. Realtime is
  // always valid-only; custom mode applies the same rule to every interview
  // capability because no custom route may run on an unproven credential.
  const validOnly =
    options.requireValidated === true ||
    capability === "realtime" ||
    (activeMode === "custom" && capability !== "scorer");
  const usable = validOnly
    ? serving.filter((candidate) => candidate.credentialStatus === "valid")
    : serving;
  const dedicated = usable.filter((candidate) => {
    const caps = capabilitiesJsonSchema.parse(candidate.capabilitiesJson);
    // Scorer gates reports rather than a runtime call, so it does not make a
    // row mixed for routing purposes.
    const runtimeCaps = Object.keys(caps).filter((key) => key !== "scorer");
    return (
      capability in caps &&
      runtimeCaps.length === (capability === "scorer" ? 0 : 1) &&
      (capability === "scorer" || runtimeCaps[0] === capability)
    );
  });
  const pool = dedicated.length > 0 ? dedicated : usable;
  return (
    pool.find((candidate) => candidate.credentialStatus === "valid") ??
    (validOnly ? undefined : pool[0]) ??
    null
  );
}

/** Enabled rows + active mode, the shared input to routing and the indicator. */
async function loadSelectionContext(userId: string): Promise<{
  rows: SelectedConfig[];
  mode: RuntimeMode | null;
}> {
  const [rows, mode] = await Promise.all([
    db.userProviderConfiguration.findMany({
      where: { userId, isEnabled: true },
      select: CONFIG_SELECT,
      orderBy: { updatedAt: "desc" },
    }),
    getActiveRuntimeMode(userId),
  ]);
  return { rows, mode };
}

/** Attach the server's per-capability pick to credential-free summaries. */
export function withResolvedFor(
  summaries: ProviderConfigSummary[],
  enabledRows: SelectionCandidate[],
  mode: RuntimeMode | null,
): ProviderConfigSummary[] {
  const activeIds = new Map<Capability, string>();
  for (const capability of CAPABILITIES) {
    const chosen = pickServingRow(enabledRows, capability, mode);
    if (chosen) activeIds.set(capability, chosen.userProviderConfigurationId);
  }
  return summaries.map((summary) => ({
    ...summary,
    resolvedFor: CAPABILITIES.filter(
      (capability) => activeIds.get(capability) === summary.userProviderConfigurationId,
    ),
  }));
}

/** Re-annotate a single-row response (create / PATCH / activate). */
async function resolvedSummary(
  userId: string,
  summary: ProviderConfigSummary,
): Promise<ProviderConfigSummary> {
  const { rows, mode } = await loadSelectionContext(userId);
  return withResolvedFor([summary], rows, mode)[0]!;
}

/** Credential-free listing of the caller's configurations. */
export async function listProviderConfigurations(
  userId: string,
): Promise<ProviderConfigSummary[]> {
  const parsedUser = parseUserId(userId);
  const [rows, mode] = await Promise.all([
    db.userProviderConfiguration.findMany({
      where: { userId: parsedUser },
      select: CONFIG_SELECT,
      // Most recently changed first: after a mode switch the newest matching
      // configuration is the one the runtime should prefer.
      orderBy: { updatedAt: "desc" },
    }),
    getActiveRuntimeMode(parsedUser),
  ]);
  return withResolvedFor(
    rows.map(toSummary),
    rows.filter((row) => row.isEnabled),
    mode,
  );
}

/**
 * Resolves an enabled configuration that serves the given capability, and —
 * only here, only for the outbound call — decrypts the stored credential
 * (ADR-0005). The returned plaintext must be handed straight to the provider
 * adapter; never cached, logged or returned to a client.
 */
/**
 * The account's active runtime mode is the default for NEW interviews, not a
 * rule for existing ones. A custom session must keep resolving its asr routes
 * even after the owner flips the account default to realtime, otherwise
 * switching modes retroactively breaks every interview already in progress
 * ("Speech recognition is not configured"). ASR callers inside a session
 * therefore resolve against the session's own mode.
 *
 * Composed capabilities used by typed turns (their LLM and the TTS that speaks
 * the reply) deliberately do NOT use this helper: a typed turn is a composed
 * pipeline regardless of the session's selected runtime, and realtime provider
 * rows need not carry llm/tts. They resolve mode-agnostically with
 * `ignoreActiveMode: true` AND `requireValidated: true`, so the row that
 * actually serves the capability is selected instead of failing, but only when
 * its credential has been proven. The selected runtime decides which pipeline
 * runs; a composed capability must still come from a validated row, with no
 * silent substitution. Realtime-session ASR is never used, so it stays
 * session-mode-scoped.
 */
export function runtimeModeForSession(value: string | null | undefined): RuntimeMode {
  return value === "preset_realtime" ? "realtime" : "custom";
}

export async function resolveForOutboundCall(
  userId: string,
  capability: Capability,
  options: {
    ignoreActiveMode?: boolean;
    mode?: RuntimeMode | null;
    /**
     * Composed capability rule: the selected runtime decides which pipeline
     * runs, but a capability composed into that pipeline (typed-turn LLM, the
     * TTS that speaks a reply, the opening greeting) must come from a row whose
     * credential is `valid`. Forces the valid-only filter even when
     * `activeMode` is `null`, so mode-agnostic resolution can never select an
     * unvalidated credential. No silent substitution.
     */
    requireValidated?: boolean;
  } = {},
): Promise<ProviderRoute> {
  const parsedUser = parseUserId(userId);
  if (!CAPABILITIES.includes(capability)) {
    throw new ProviderConfigError("invalid_input", "Unknown capability.");
  }

  // Selection is shared verbatim with the credential-free UI indicator so
  // the dropdown shows the row the runtime will actually use. Rows with a
  // failed/unvalidated credential are filtered before the dedicated pool is
  // built (always for realtime, for every interview capability in custom
  // mode, and always when the caller passes requireValidated for a composed
  // capability); see pickServingRow().
  const cachedMode =
    options.mode === undefined && !options.ignoreActiveMode
      ? await readCachedRuntimeMode(parsedUser)
      : undefined;
  const activeMode =
    options.mode !== undefined
      ? options.mode
      : options.ignoreActiveMode
        ? null
        : cachedMode !== undefined
          ? cachedMode
          : await getActiveRuntimeMode(parsedUser);
  const shouldCacheMode =
    options.mode === undefined && !options.ignoreActiveMode && cachedMode === undefined;
  const selector = routeSelector(capability, activeMode, options.requireValidated === true);
  const cachedRoute = await readCachedRoute(parsedUser, selector);
  if (cachedRoute) return cachedRoute;

  // Fence the publish below: if a configuration write invalidates this user
  // while the query runs, the generation changes and this route is not
  // written back (an in-flight resolver must never resurrect a disabled row).
  const cacheGeneration = await readProviderCacheGeneration(parsedUser);

  const rows = await db.userProviderConfiguration.findMany({
    where: { userId: parsedUser, isEnabled: true },
    // Latest configuration first; a validated connection still wins below.
    orderBy: { updatedAt: "desc" },
  });
  const row = pickServingRow(rows, capability, activeMode, {
    requireValidated: options.requireValidated,
  });
  if (!row) {
    throw new ProviderConfigError(
      "not_found",
      `No enabled provider configuration serves the ${capability} capability.`,
    );
  }

  let baseUrl: string;
  if (row.providerType === "custom") {
    if (!row.baseUrl) {
      // Guarded by the DB CHECK; fail closed rather than call anywhere.
      throw new ProviderConfigError("invalid_base_url", "Custom configuration has no Base URL.");
    }
    baseUrl = row.baseUrl;
  } else {
    const preset = getPresetAdapter(row.providerName);
    if (!preset) {
      // Registry drift vs stored data — fail closed, never guess an endpoint.
      throw new ProviderConfigError(
        "unknown_preset",
        `Preset "${row.providerName}" is no longer registered.`,
      );
    }
    baseUrl = preset.defaultBaseUrl;
  }

  const capabilities = capabilitiesJsonSchema.parse(row.capabilitiesJson);
  const modelId = capabilities[capability]?.modelId;
  if (!modelId) {
    throw new ProviderConfigError(
      "not_found",
      `The configuration does not define a model for the ${capability} capability.`,
    );
  }

  const envelopeBytes = row.encryptedApiKey;
  if (!envelopeBytes || !row.encryptionKeyVersion) {
    throw new ProviderConfigError(
      "missing_credential",
      "The configuration has no stored credential.",
    );
  }

  const route: ProviderRoute = {
    providerName: row.providerName,
    providerType: row.providerType as ProviderType,
    baseUrl,
    modelId,
    // Capability-scoped voice choice (FR-PROVIDER-004); absent means the
    // provider's own default voice at synthesis time.
    voiceId: capabilities[capability]?.voiceId,
    // Prisma 7 driver adapters deliver Bytes as Uint8Array (no Buffer
    // toString encodings); decode explicitly to the envelope string.
    apiKey: decryptApiKey(new TextDecoder().decode(envelopeBytes)),
  };
  // Cached sealed with the same master key as the database envelope: the
  // shared cache never holds a plaintext API key (ADR-0005). The publish is
  // conditional on the generation read before the database query.
  await storeCachedRoute(parsedUser, selector, route, {
    ...(shouldCacheMode ? { mode: activeMode } : {}),
    generation: cacheGeneration,
  });
  return route;
}

/**
 * Credential-free resolution of the enabled provider + model for a
 * capability (ADR-0005). For the case where the server must know WHICH
 * provider model the candidate has enabled without making an outbound call
 * (e.g. rendering the live-voice room page, which shows the model id):
 * resolves the oldest enabled row serving the capability and returns
 * only the provider name and model id. It never reads or decrypts
 * `encrypted_api_key` (write-only invariant), and the result is not an
 * authorization to call the provider.
 *
 * Fails closed with `ProviderConfigError` when no enabled row serves the
 * capability or the capability has no configured model — callers must
 * explain the situation to the user (the room page surfaces the reason and
 * how to fix it); they never fail silently.
 */
export async function resolveEnabledModel(
  userId: string,
  capability: Capability,
): Promise<{ providerName: string; modelId: string }> {
  const parsedUser = parseUserId(userId);
  if (!CAPABILITIES.includes(capability)) {
    throw new ProviderConfigError("invalid_input", "Unknown capability.");
  }

  const rows = await db.userProviderConfiguration.findMany({
    where: { userId: parsedUser, isEnabled: true },
    orderBy: { createdAt: "asc" },
    // Credential-free resolution: never read (let alone decrypt) the key.
    select: { providerType: true, providerName: true, capabilitiesJson: true },
  });
  const row = rows.find(
    (candidate) => capability in capabilitiesJsonSchema.parse(candidate.capabilitiesJson),
  );
  if (!row) {
    throw new ProviderConfigError(
      "not_found",
      `No enabled provider configuration serves the ${capability} capability.`,
    );
  }
  if (row.providerType === "preset" && !getPresetAdapter(row.providerName)) {
    // Registry drift vs stored data — fail closed, same as the outbound path.
    throw new ProviderConfigError(
      "unknown_preset",
      `Preset "${row.providerName}" is no longer registered.`,
    );
  }

  const capabilities = capabilitiesJsonSchema.parse(row.capabilitiesJson);
  const modelId = capabilities[capability]?.modelId;
  if (!modelId) {
    throw new ProviderConfigError(
      "not_found",
      `The configuration does not define a model for the ${capability} capability.`,
    );
  }
  return { providerName: row.providerName, modelId };
}

/** Deletes an owned configuration row (credentials destroyed with it). */
export async function setActiveCapability(
  userId: string,
  providerName: string,
  capability: unknown,
): Promise<ProviderConfigSummary> {
  const parsedUser = parseUserId(userId);
  const parsed = z
    .object({
      capability: z.enum(CAPABILITIES, {
        error: "Unknown capability.",
      }),
    })
    .strict()
    .safeParse({ capability });
  if (!parsed.success) {
    throw new ProviderConfigError(
      "invalid_input",
      parsed.error.issues[0]?.message ?? "Unknown capability.",
    );
  }
  const cap = parsed.data.capability;

  const updated = await db.$transaction(async (tx) => {
    // Serialize activations for this user: overlapping calls (double submit,
    // two dashboard tabs) must see each other's committed writes, instead of
    // both reading "no active row" and enabling one row each.
    await tx.$queryRaw`SELECT user_id FROM user_account WHERE user_id = ${parsedUser}::uuid FOR UPDATE`;
    // Read the mode inside the locked transaction: all mode-writing paths use
    // this same account lock, so coverage decisions see the protected value.
    const account = await tx.userAccount.findUnique({
      where: { userId: parsedUser },
      select: { activeRuntimeMode: true },
    });
    const rawMode = account?.activeRuntimeMode;
    const activeMode: RuntimeMode | null =
      rawMode === "realtime" || rawMode === "custom" ? rawMode : null;

    const sameProvider = await tx.userProviderConfiguration.findMany({
      where: { userId: parsedUser, providerName },
    });
    if (sameProvider.length === 0) {
      throw new ProviderConfigError(
        "not_found",
        "Provider configuration not found.",
      );
    }
    // One provider name may have several rows, one per capability. Select the
    // row that actually serves the requested capability, never an arbitrary
    // first row in database order.
    const row = sameProvider.find(
      (candidate) => cap in capabilitiesJsonSchema.parse(candidate.capabilitiesJson),
    );
    if (!row) {
      throw new ProviderConfigError(
        "capability_not_supported",
        `The configuration does not serve the ${cap} capability.`,
      );
    }

    // Apply the same enable gate as PATCH before disabling anything: a failed
    // probe must not replace a working configuration with a broken one.
    assertEnablementAllowed(
      row.credentialStatus as "unvalidated" | "valid" | "invalid",
      true,
    );
    // Realtime routing is valid-only (see pickServingRow): an unvalidated
    // target must not displace a working realtime row before it has been
    // proven by the capability probe.
    if (cap === "realtime" && row.credentialStatus !== "valid") {
      throw new ProviderConfigError(
        "probe_failed",
        "Test the realtime configuration before making it active.",
      );
    }

    // Deactivate other enabled rows that serve the capability, but keep a
    // shared row enabled when it is the only enabled row for one of its OTHER
    // capabilities: ASR, LLM and TTS are independently configurable, so a
    // switch must not silently remove another capability's selection.
    const candidates = await tx.userProviderConfiguration.findMany({
      where: { userId: parsedUser, isEnabled: true },
      select: {
        userProviderConfigurationId: true,
        capabilitiesJson: true,
        credentialStatus: true,
      },
    });
    const servedBy = (candidate: { capabilitiesJson: unknown }): CapabilitiesJson =>
      capabilitiesJsonSchema.parse(candidate.capabilitiesJson);
    // Count coverage only when the outbound resolver would actually select the
    // kept row for that capability. Reuse pickServingRow() with the active mode
    // so an LLM-only row is not treated as a replacement in realtime mode (the
    // resolver only returns LLM rows that also serve realtime there). A staying
    // row therefore counts only when the resolver could route `other` to it.
    const covers = (kept: SelectionCandidate, other: Capability): boolean =>
      pickServingRow([kept], other, activeMode) !== null;
    // The chosen row plus rows that do not serve this capability are never
    // disabled; only these can keep another capability available.
    const staying = [
      row,
      ...candidates.filter((candidate) => !(cap in servedBy(candidate))),
    ];
    const toDisable = candidates
      .filter((candidate) => {
        if (candidate.userProviderConfigurationId === row.userProviderConfigurationId) return false;
        const caps = servedBy(candidate);
        if (!(cap in caps)) return false;
        return !Object.keys(caps).some(
          (other) =>
            other !== cap &&
            !staying.some(
              (kept) =>
                kept.userProviderConfigurationId !== candidate.userProviderConfigurationId &&
                covers(kept, other as Capability),
            ),
        );
      })
      .map((candidate) => candidate.userProviderConfigurationId);
    if (toDisable.length > 0) {
      await tx.userProviderConfiguration.updateMany({
        where: { userProviderConfigurationId: { in: toDisable } },
        data: { isEnabled: false },
      });
    }
    await tx.userProviderConfiguration.update({
      where: { userProviderConfigurationId: row.userProviderConfigurationId },
      data: { isEnabled: true, configurationVersion: { increment: 1 } },
    });

    return tx.userProviderConfiguration.findFirstOrThrow({
      where: { userProviderConfigurationId: row.userProviderConfigurationId },
      select: CONFIG_SELECT,
    });
  });
  // Annotate after commit so the indicator reflects every row this activation
  // just enabled/disabled, not a stale pre-transaction snapshot.
  await invalidateProviderCache(parsedUser);
  return resolvedSummary(parsedUser, toSummary(updated));
}

export async function deleteProviderConfiguration(
  userId: string,
  providerName: string,
  configId?: string,
): Promise<void> {
  const parsedUser = parseUserId(userId);
  const id = parseOptionalConfigId(configId);
  if (id !== undefined) {
    const result = await db.userProviderConfiguration.deleteMany({
      where: { userId: parsedUser, providerName, userProviderConfigurationId: id },
    });
    if (result.count === 0) {
      throw new ProviderConfigError("not_found", "Provider configuration not found.");
    }
    return;
  }

  // Name-only deletion is retained for a single row. Several rows of the same
  // name are legal (one per capability), so deleting all of them by name would
  // be destructive; require an explicit id instead.
  const matches = await db.userProviderConfiguration.findMany({
    where: { userId: parsedUser, providerName },
    select: { userProviderConfigurationId: true },
  });
  if (matches.length === 0) {
    throw new ProviderConfigError("not_found", "Provider configuration not found.");
  }
  if (matches.length > 1) {
    throw new ProviderConfigError(
      "config_ambiguous",
      `Multiple "${providerName}" configurations exist. Specify a configuration id to delete one.`,
    );
  }
  await db.userProviderConfiguration.deleteMany({
    where: {
      userId: parsedUser,
      providerName,
      userProviderConfigurationId: matches[0]!.userProviderConfigurationId,
    },
  });
  await invalidateProviderCache(parsedUser);
}
