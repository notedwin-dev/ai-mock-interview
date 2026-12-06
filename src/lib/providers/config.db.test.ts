import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import {
  createProviderConfiguration,
  deleteProviderConfiguration,
  getActiveRuntimeMode,
  listProviderConfigurations,
  resolveEnabledModel,
  resolveForOutboundCall,
  setActiveRuntimeMode,
  updateProviderConfiguration,
} from "./config";

/**
 * Integration tests for the provider configuration service against the
 * dedicated TEST_DATABASE_URL database (see docs/TESTING.md). The whole suite
 * is skipped when the variable is unset, so the default `pnpm test` stays
 * hermetic. Hooks live inside the gated describe so nothing runs — and
 * nothing connects — when the database is not provided.
 *
 * The database must be disposable: the suite truncates the tables it touches
 * before and after each test (never a dev/prod database).
 */

const TEST_DATABASE_URL = process.env["TEST_DATABASE_URL"];
const d = describe.skipIf(!TEST_DATABASE_URL);

const TABLES = [`"user_account"`, `"user_provider_configuration"`];

let db: PrismaClient;

d("provider configuration service (integration)", () => {
  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }) });
    // The service parses the master key lazily per call, so setting a
    // test-scoped key here is sufficient and never depends on real .env secrets.
    process.env["PROVIDER_ENCRYPTION_MASTER_KEY"] = randomBytes(32).toString("base64");
    process.env["PROVIDER_ENCRYPTION_KEY_VERSION"] = "vtest";
  });

  afterAll(async () => {
    await db.$disconnect();
    delete process.env["PROVIDER_ENCRYPTION_MASTER_KEY"];
    delete process.env["PROVIDER_ENCRYPTION_KEY_VERSION"];
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  afterEach(async () => {
    await db.$executeRawUnsafe(`TRUNCATE TABLE ${TABLES.join(", ")} CASCADE`);
  });

  let userSeq = 0;
  async function createUser(): Promise<string> {
    const account = await db.userAccount.create({
      data: {
        email: `provider-config-${Date.now().toString(36)}-${++userSeq}@example.com`,
        passwordHash: "argon2id-test-hash",
        accountRole: "candidate",
      },
    });
    return account.userId;
  }

  /** Simulate a passed capability probe: custom-mode outbound routes are valid-only. */
  async function markValid(userId: string, providerName: string): Promise<void> {
    await db.userProviderConfiguration.updateMany({
      where: { userId, providerName },
      data: { credentialStatus: "valid" },
    });
  }

  const customInput = {
    providerType: "custom",
    providerName: "my-endpoint",
    baseUrl: "  https://API.Example.COM/v1  ",
    apiKey: "sk-plaintext-secret",
    capabilities: { llm: { modelId: "gpt-4o" } },
  };

  const presetInput = {
    providerType: "preset",
    providerName: "openai",
    apiKey: "sk-openai-key",
    capabilities: { asr: { modelId: "whisper-1" }, llm: { modelId: "gpt-4o" } },
  };

  it("creates a custom configuration with normalised Base URL and encrypted key", async () => {
    const userId = await createUser();
    const summary = await createProviderConfiguration(userId, customInput);

    expect(summary.providerType).toBe("custom");
    expect(summary.baseUrl).toBe("https://api.example.com/v1");
    expect(summary.credentialStatus).toBe("unvalidated");
    expect(summary.isEnabled).toBe(true);
    expect(summary.configurationVersion).toBe(1);

    const row = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "my-endpoint" },
    });
    expect(row).not.toBeNull();
    const envelope = new TextDecoder().decode(row!.encryptedApiKey!);
    expect(envelope).not.toContain("sk-plaintext-secret");
    expect(envelope).toMatch(/^vvtest:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(row!.encryptionKeyVersion).toBe("vtest");
  });

  it("creates a preset configuration without a Base URL (registry supplies it)", async () => {
    const userId = await createUser();
    const summary = await createProviderConfiguration(userId, presetInput);
    expect(summary.baseUrl).toBeNull();
    expect(Object.keys(summary.capabilities).sort()).toEqual(["asr", "llm"]);
  });

  it("rejects the same provider configured twice for the same capability", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);
    await expect(
      createProviderConfiguration(userId, { ...customInput, apiKey: "sk-other" }),
    ).rejects.toMatchObject({ code: "config_exists" });
  });

  it("allows the same provider for different capabilities (no per-capability exclusivity)", async () => {
    const userId = await createUser();
    const asr = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-asr",
      capabilities: { asr: { modelId: "asr-model" } },
    });
    const llm = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-llm",
      capabilities: { llm: { modelId: "llm-model" } },
    });
    expect(asr.userProviderConfigurationId).not.toBe(llm.userProviderConfigurationId);
    const rows = await listProviderConfigurations(userId);
    expect(rows.filter((row) => row.providerName === "google")).toHaveLength(2);
  });

  it("targets the exact row when several configurations share a provider name", async () => {
    const userId = await createUser();
    const asr = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-asr",
      capabilities: { asr: { modelId: "asr-model" } },
    });
    const llm = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-llm",
      capabilities: { llm: { modelId: "llm-model" } },
    });

    const patched = await updateProviderConfiguration(
      userId,
      "google",
      { isEnabled: false },
      llm.userProviderConfigurationId,
    );
    expect(patched.userProviderConfigurationId).toBe(llm.userProviderConfigurationId);
    expect(patched.isEnabled).toBe(false);
    const rowsAfterPatch = await listProviderConfigurations(userId);
    expect(rowsAfterPatch.find((row) => row.userProviderConfigurationId === asr.userProviderConfigurationId)?.isEnabled).toBe(true);

    await deleteProviderConfiguration(userId, "google", llm.userProviderConfigurationId);
    const rowsAfterDelete = await listProviderConfigurations(userId);
    expect(rowsAfterDelete.map((row) => row.userProviderConfigurationId)).toEqual([
      asr.userProviderConfigurationId,
    ]);
  });

  it("accepts the openai TTS preset and still rejects undeclared capabilities", async () => {
    const userId = await createUser();
    // Adding tts to OpenAI is now an approved preset capability: it must be
    // accepted without inventing a new provider row.
    const tts = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "openai",
      apiKey: "sk-x",
      capabilities: { tts: { modelId: "gpt-4o-mini-tts" } },
    });
    expect(Object.keys(tts.capabilities)).toEqual(["tts"]);

    // A capability a preset does NOT declare is still rejected.
    await expect(
      createProviderConfiguration(userId, {
        providerType: "preset",
        providerName: "anthropic",
        apiKey: "sk-y",
        capabilities: { tts: { modelId: "tts-1" } },
      }),
    ).rejects.toMatchObject({ code: "capability_not_supported" });
  });

  it("reuses the stored credential when a TTS capability is added to an existing preset row", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "openai",
      apiKey: "sk-openai-stored-key",
      capabilities: { llm: { modelId: "gpt-4o" } },
    });

    const before = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "openai" },
    });
    const bytesBefore = Buffer.from(before!.encryptedApiKey!).toString("base64");

    // A capabilities PATCH with NO apiKey must not force re-entry of the key:
    // the stored encrypted envelope is kept byte-identical.
    const updated = await updateProviderConfiguration(userId, "openai", {
      capabilities: {
        llm: { modelId: "gpt-4o" },
        tts: { modelId: "gpt-4o-mini-tts" },
      },
    });

    expect(Object.keys(updated.capabilities).sort()).toEqual(["llm", "tts"]);
    expect(updated.credentialStatus).toBe("unvalidated"); // material change → retest
    const after = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "openai" },
    });
    expect(Buffer.from(after!.encryptedApiKey!).toString("base64")).toBe(bytesBefore);
    expect(after!.encryptionKeyVersion).toBe("vtest");

    // The reused credential still resolves for outbound TTS calls (after the
    // probe has validated the material change in custom mode).
    await markValid(userId, "openai");
    const resolved = await resolveForOutboundCall(userId, "tts");
    expect(resolved.modelId).toBe("gpt-4o-mini-tts");
    expect(resolved.apiKey).toBe("sk-openai-stored-key");
  });

  it("stores the TTS voice with its capability and resolves it for outbound calls", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "openai",
      apiKey: "sk-openai-voice",
      capabilities: { tts: { modelId: "gpt-4o-mini-tts", voiceId: "nova" } },
    });

    const listed = await listProviderConfigurations(userId);
    expect(listed[0]!.capabilities.tts?.voiceId).toBe("nova");
    await markValid(userId, "openai");
    const resolved = await resolveForOutboundCall(userId, "tts");
    expect(resolved.voiceId).toBe("nova");

    // Choosing "Provider default" omits voiceId, clearing the stored choice.
    await updateProviderConfiguration(userId, "openai", {
      capabilities: { tts: { modelId: "gpt-4o-mini-tts" } },
    });
    await markValid(userId, "openai");
    const cleared = await resolveForOutboundCall(userId, "tts");
    expect(cleared.voiceId).toBeUndefined();
  });

  it("rejects unknown presets, reserved custom names and missing credentials/URL", async () => {
    const userId = await createUser();
    await expect(
      createProviderConfiguration(userId, {
        providerType: "preset",
        providerName: "does-not-exist",
        apiKey: "sk-x",
        capabilities: { llm: { modelId: "x" } },
      }),
    ).rejects.toMatchObject({ code: "unknown_preset" });

    await expect(
      createProviderConfiguration(userId, {
        providerType: "custom",
        providerName: "openai",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-x",
        capabilities: { llm: { modelId: "x" } },
      }),
    ).rejects.toMatchObject({ code: "reserved_preset_name" });

    await expect(
      createProviderConfiguration(userId, {
        providerType: "custom",
        providerName: "my-endpoint",
        baseUrl: "https://api.example.com/v1",
        capabilities: { llm: { modelId: "x" } },
      }),
    ).rejects.toMatchObject({ code: "missing_credential" });

    await expect(
      createProviderConfiguration(userId, {
        providerType: "custom",
        providerName: "my-endpoint",
        apiKey: "sk-x",
        capabilities: { llm: { modelId: "x" } },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await expect(
      createProviderConfiguration(userId, {
        providerType: "preset",
        providerName: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-x",
        capabilities: { llm: { modelId: "x" } },
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("never exposes credential material in summaries (write-only invariant)", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);

    const list = await listProviderConfigurations(userId);
    expect(list).toHaveLength(1);
    for (const summary of list) {
      const serialised = JSON.stringify(summary);
      expect(serialised).not.toContain("sk-plaintext-secret");
      expect(serialised).not.toContain("encryptedApiKey");
      expect(serialised).not.toContain("encryptionKeyVersion");
      expect(Object.hasOwn(summary, "encryptedApiKey")).toBe(false);
    }
  });

  it("updates capabilities without the key: envelope bytes stay identical, status resets", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, presetInput);

    const before = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "openai" },
    });
    const bytesBefore = Buffer.from(before!.encryptedApiKey!).toString("base64");

    const updated = await updateProviderConfiguration(userId, "openai", {
      capabilities: { llm: { modelId: "gpt-4o-mini" } },
    });

    expect(updated.credentialStatus).toBe("unvalidated");
    expect(updated.configurationVersion).toBe(2);
    expect(Object.keys(updated.capabilities)).toEqual(["llm"]);

    const after = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "openai" },
    });
    expect(Buffer.from(after!.encryptedApiKey!).toString("base64")).toBe(bytesBefore);
    expect(after!.encryptionKeyVersion).toBe("vtest");
  });

  it("re-encrypts on key change and resets the credential status", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);

    const before = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "my-endpoint" },
    });
    const bytesBefore = Buffer.from(before!.encryptedApiKey!).toString("base64");

    const updated = await updateProviderConfiguration(userId, "my-endpoint", {
      apiKey: "sk-replaced-key",
    });
    expect(updated.credentialStatus).toBe("unvalidated");
    expect(updated.configurationVersion).toBe(2);

    const after = await db.userProviderConfiguration.findFirst({
      where: { userId, providerName: "my-endpoint" },
    });
    expect(Buffer.from(after!.encryptedApiKey!).toString("base64")).not.toBe(bytesBefore);
  });

  it("an isEnabled toggle alone never invalidates the credential", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);

    await db.userProviderConfiguration.updateMany({
      where: { userId, providerName: "my-endpoint" },
      data: { credentialStatus: "valid" },
    });

    const updated = await updateProviderConfiguration(userId, "my-endpoint", {
      isEnabled: false,
    });
    expect(updated.isEnabled).toBe(false);
    expect(updated.credentialStatus).toBe("valid");
    expect(updated.configurationVersion).toBe(2);
  });

  it("resolves an enabled configuration for an outbound call and decrypts it", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);
    await markValid(userId, "my-endpoint");

    const resolved = await resolveForOutboundCall(userId, "llm");
    expect(resolved.providerName).toBe("my-endpoint");
    expect(resolved.providerType).toBe("custom");
    expect(resolved.baseUrl).toBe("https://api.example.com/v1");
    expect(resolved.modelId).toBe("gpt-4o");
    expect(resolved.apiKey).toBe("sk-plaintext-secret");
  });

  // Both test sets kept: the runtime-batch cases below and our credential-free
  // resolveEnabledModel case further down.
  it("locks realtime model IDs to the admin-fixed value", async () => {
    const userId = await createUser();
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-plaintext-secret",
      capabilities: { realtime: { modelId: "user-invented-model" } },
    });
    expect(realtime.capabilities.realtime?.modelId).toBe("gemini-3.8-live-extended-thinking");
  });

  it("accepts the elevenlabs preset for realtime and locks its admin-fixed model", async () => {
    // ElevenLabs realtime is a declared preset
    // capability (OpenAI-compatible Realtime API), so configuration must go
    // through the same admin-fixed-model rule as google.
    const userId = await createUser();
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "elevenlabs",
      apiKey: "sk_elevenlabs_test_key",
      capabilities: { realtime: { modelId: "user-invented-model" } },
    });
    expect(realtime.capabilities.realtime?.modelId).toBe("eleven_realtime_v1_mini");
    expect(realtime.credentialStatus).toBe("unvalidated");
  });

  it("does not let a PATCH smuggle in a different realtime model", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-realtime",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    const updated = await updateProviderConfiguration(userId, "google", {
      capabilities: { realtime: { modelId: "gpt-4o-mini-transcribe" } },
    });
    expect(updated.capabilities.realtime?.modelId).toBe("gemini-3.8-live-extended-thinking");
  });

  it("keeps both runtimes saved and uses only the active mode for outbound calls", async () => {
    const userId = await createUser();
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-realtime",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    const custom = await createProviderConfiguration(userId, customInput);

    expect((await listProviderConfigurations(userId))).toHaveLength(2);

    // Explicitly choosing one mode does not delete or disable the other's row.
    await setActiveRuntimeMode(userId, "custom");
    expect(await getActiveRuntimeMode(userId)).toBe("custom");
    await markValid(userId, custom.providerName);
    const llm = await resolveForOutboundCall(userId, "llm");
    expect(llm.providerName).toBe(custom.providerName);
    expect(llm.modelId).toBe("gpt-4o");
    await expect(resolveForOutboundCall(userId, "realtime")).rejects.toMatchObject({
      code: "not_found",
    });

    // Realtime never launches on an unvalidated credential — simulate the
    // successful probe before expecting the route to resolve.
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: realtime.userProviderConfigurationId },
      data: { credentialStatus: "valid" },
    });
    await setActiveRuntimeMode(userId, "realtime");
    const live = await resolveForOutboundCall(userId, "realtime");
    expect(live.providerName).toBe(realtime.providerName);
    await expect(resolveForOutboundCall(userId, "llm")).rejects.toMatchObject({
      code: "not_found",
    });
    // The account default is for NEW interviews only. A caller inside an
    // existing custom session passes that session's mode, so flipping the
    // default to realtime cannot retroactively disable asr/llm/tts for it.
    const customSession = await resolveForOutboundCall(userId, "llm", {
      mode: "custom",
    });
    expect(customSession.modelId).toBeTruthy();
  });

  it("resolves typed-turn llm and tts mode-agnostically in a realtime session", async () => {
    // Regression: a typed turn is a composed capability. The session may select
    // preset_realtime (whose row carries only `realtime`), yet its answer still
    // needs an llm and the tts that speaks the reply. Scoping those lookups to
    // the session mode throws not_found and the turn can never complete.
    const userId = await createUser();
    const realtime = await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-realtime",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    const composed = await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "typed-endpoint",
      capabilities: { llm: { modelId: "gpt-4o" }, tts: { modelId: "tts-1" } },
    });
    await markValid(userId, realtime.providerName);
    await markValid(userId, composed.providerName);
    await setActiveRuntimeMode(userId, "realtime");

    // The realtime row serves no composed capability, so a mode-scoped lookup
    // fails exactly as it did for the reported typed turn.
    await expect(resolveForOutboundCall(userId, "realtime")).resolves.toMatchObject({
      providerName: realtime.providerName,
    });
    await expect(
      resolveForOutboundCall(userId, "llm", { mode: "realtime" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      resolveForOutboundCall(userId, "tts", { mode: "realtime" }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Composed capabilities ignore the session mode and select the serving row.
    const llm = await resolveForOutboundCall(userId, "llm", { ignoreActiveMode: true });
    expect(llm.providerName).toBe(composed.providerName);
    expect(llm.modelId).toBe("gpt-4o");
    const tts = await resolveForOutboundCall(userId, "tts", { ignoreActiveMode: true });
    expect(tts.providerName).toBe(composed.providerName);
    expect(tts.modelId).toBe("tts-1");
  });

  it("never composes a capability from an unvalidated credential", async () => {
    const userId = await createUser();
    // The only enabled tts row was never probed. Mode-agnostic resolution
    // without the guard returns it; the composed-capability rule must not.
    await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "unvalidated-tts",
      capabilities: { tts: { modelId: "tts-1" } },
    });

    const plain = await resolveForOutboundCall(userId, "tts", { ignoreActiveMode: true });
    expect(plain.providerName).toBe("unvalidated-tts");
    await expect(
      resolveForOutboundCall(userId, "tts", {
        ignoreActiveMode: true,
        requireValidated: true,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Validating the same row makes it selectable again — no substitution.
    await markValid(userId, "unvalidated-tts");
    const validated = await resolveForOutboundCall(userId, "tts", {
      ignoreActiveMode: true,
      requireValidated: true,
    });
    expect(validated.providerName).toBe("unvalidated-tts");
    expect(validated.modelId).toBe("tts-1");
  });

  it("never resolves an unvalidated realtime credential for launch", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      providerType: "preset",
      providerName: "google",
      apiKey: "sk-google-realtime",
      capabilities: { realtime: { modelId: "gemini-3.8-live-extended-thinking" } },
    });
    await expect(resolveForOutboundCall(userId, "realtime")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("prefers a validated route over an older unvalidated row for outbound calls", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "old-dummy",
      capabilities: { llm: { modelId: "dummy-model" } },
    });
    const validated = await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "valid-provider",
      capabilities: { llm: { modelId: "free-model" } },
    });
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: validated.userProviderConfigurationId },
      data: { credentialStatus: "valid" },
    });

    const resolved = await resolveForOutboundCall(userId, "llm");
    expect(resolved.providerName).toBe("valid-provider");
    expect(resolved.modelId).toBe("free-model");
  });

  it("refuses to re-enable a configuration whose probe marked it invalid", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);

    // Simulate the persisted post-probe state after a failed capability test:
    // the probe stores "invalid" AND disables the row (FR-PROVIDER-006 —
    // a failed test prevents the capability being or remaining enabled).
    const row = await db.userProviderConfiguration.findFirstOrThrow({
      where: { userId, providerName: "my-endpoint" },
    });
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: row.userProviderConfigurationId },
      data: { credentialStatus: "invalid", isEnabled: false },
    });

    await expect(updateProviderConfiguration(userId, "my-endpoint", { isEnabled: true })).rejects
      .toMatchObject({ code: "probe_failed" });
    expect((await listProviderConfigurations(userId))[0]?.isEnabled).toBe(false);
  });

  it("allows re-enabling in the same patch that fixes the credential", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);
    const row = await db.userProviderConfiguration.findFirstOrThrow({
      where: { userId, providerName: "my-endpoint" },
    });
    await db.userProviderConfiguration.update({
      where: { userProviderConfigurationId: row.userProviderConfigurationId },
      data: { credentialStatus: "invalid", isEnabled: false },
    });

    // A re-saved key is a material change: the status resets to unvalidated,
    // so the failed probe must no longer block enabling.
    const updated = await updateProviderConfiguration(userId, "my-endpoint", {
      apiKey: "sk-fixed-key",
      isEnabled: true,
    });
    expect(updated.isEnabled).toBe(true);
    expect(updated.credentialStatus).toBe("unvalidated");
  });

  it("resolves preset Base URLs from the registry at call time", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, presetInput);
    await markValid(userId, "openai");

    const resolved = await resolveForOutboundCall(userId, "asr");
    expect(resolved.baseUrl).toBe("https://api.openai.com/v1");
    expect(resolved.modelId).toBe("whisper-1");
    expect(resolved.apiKey).toBe("sk-openai-key");
  });

  it("resolves the scorer capability from a configuration (FR-PROVIDER-003)", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      ...presetInput,
      capabilities: {
        llm: { modelId: "gpt-4o" },
        scorer: { modelId: "gpt-4o-mini" },
      },
    });

    const resolved = await resolveForOutboundCall(userId, "scorer");
    expect(resolved.modelId).toBe("gpt-4o-mini");
    expect(resolved.apiKey).toBe("sk-openai-key");
  });

  it("resolveEnabledModel returns provider + model WITHOUT decrypting the credential (ADR-0005)", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, {
      ...customInput,
      capabilities: { llm: { modelId: "gpt-4o" }, realtime: { modelId: "gemini-3.1-flash-live-preview" } },
    });

    const resolved = await resolveEnabledModel(userId, "realtime");
    expect(resolved).toEqual({ providerName: "my-endpoint", modelId: "gemini-3.1-flash-live-preview" });

    // Same oldest-enabled-row rule as the outbound resolver.
    await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "newer-endpoint",
      capabilities: { realtime: { modelId: "other-realtime" } },
    });
    const again = await resolveEnabledModel(userId, "realtime");
    expect(again.providerName).toBe("my-endpoint");

    // A user with nothing enabled for the capability fails closed.
    const other = await createUser();
    await expect(resolveEnabledModel(other, "realtime")).rejects.toMatchObject({ code: "not_found" });
  });

  it("fails closed when no enabled configuration serves the capability", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);

    // tts is not configured on this row
    await expect(resolveForOutboundCall(userId, "tts")).rejects.toMatchObject({
      code: "not_found",
    });

    // a disabled row must not resolve
    await updateProviderConfiguration(userId, "my-endpoint", { isEnabled: false });
    await expect(resolveForOutboundCall(userId, "llm")).rejects.toMatchObject({
      code: "not_found",
    });

    // an unknown user has nothing
    await expect(resolveForOutboundCall(randomUUID(), "llm")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("resolves the latest enabled configuration when several serve one capability", async () => {
    const userId = await createUser();
    await createProviderConfiguration(userId, customInput);
    await createProviderConfiguration(userId, {
      ...customInput,
      providerName: "newer-endpoint",
    });
    await markValid(userId, "my-endpoint");
    await markValid(userId, "newer-endpoint");

    const resolved = await resolveForOutboundCall(userId, "llm");
    expect(resolved.providerName).toBe("newer-endpoint");
  });

  it("ownership is scoped to the calling user", async () => {
    const owner = await createUser();
    const outsider = await createUser();
    await createProviderConfiguration(owner, customInput);

    const list = await listProviderConfigurations(outsider);
    expect(list).toHaveLength(0);

    await expect(
      updateProviderConfiguration(outsider, "my-endpoint", { isEnabled: false }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      deleteProviderConfiguration(outsider, "my-endpoint"),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("deletes an owned configuration and destroys the stored credential", async () => {
    const owner = await createUser();
    await createProviderConfiguration(owner, customInput);

    await deleteProviderConfiguration(owner, "my-endpoint");
    const row = await db.userProviderConfiguration.findFirst({
      where: { userId: owner, providerName: "my-endpoint" },
    });
    expect(row).toBeNull();

    await expect(deleteProviderConfiguration(owner, "my-endpoint")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("wraps non-Error zod failures as invalid_input", async () => {
    const userId = await createUser();
    await expect(
      createProviderConfiguration(userId, null),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});
