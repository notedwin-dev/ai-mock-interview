import { describe, expect, it } from "vitest";
import {
  assertEnablementAllowed,
  capabilitiesJsonSchema,
  pickServingRow,
  providerConfigInputSchema,
  ProviderConfigError,
  validateProviderRules,
  validateProviderTarget,
  withResolvedFor,
} from "./config";
import type { ProviderConfigSummary, SelectionCandidate } from "./config";
import { ProviderCryptoError } from "./encryption";

describe("capabilitiesJsonSchema", () => {
  it("accepts a subset of capabilities (one row can serve asr+llm only)", () => {
    const parsed = capabilitiesJsonSchema.parse({
      asr: { modelId: "whisper-1" },
      llm: { modelId: "gpt-4o" },
    });
    expect(parsed.asr?.modelId).toBe("whisper-1");
    expect(parsed.llm?.modelId).toBe("gpt-4o");
  });

  it("preserves exact model_id casing (never normalised)", () => {
    expect(
      capabilitiesJsonSchema.parse({ llm: { modelId: "GPT-4o-Mini" } }).llm?.modelId,
    ).toBe("GPT-4o-Mini");
  });

  it("accepts the scorer capability (FR-PROVIDER-003) with its own model_id", () => {
    const parsed = capabilitiesJsonSchema.parse({
      llm: { modelId: "gpt-4o" },
      scorer: { modelId: "gpt-4o-mini" },
    });
    expect(parsed.scorer?.modelId).toBe("gpt-4o-mini");
  });

  it("accepts the realtime capability (register Option A) with its own model_id", () => {
    const parsed = capabilitiesJsonSchema.parse({
      llm: { modelId: "gpt-4o" },
      realtime: { modelId: "realtime-agent-model" },
    });
    expect(parsed.realtime?.modelId).toBe("realtime-agent-model");
  });

  it("rejects unknown capability keys", () => {
    expect(() =>
      capabilitiesJsonSchema.parse({ stt: { modelId: "whisper-1" } }),
    ).toThrow();
  });

  it("rejects blank or missing model_id", () => {
    expect(() => capabilitiesJsonSchema.parse({ llm: { modelId: "   " } })).toThrow();
    expect(() => capabilitiesJsonSchema.parse({ llm: {} })).toThrow();
  });

  it("rejects model_id beyond the 200-character limit", () => {
    expect(() =>
      capabilitiesJsonSchema.parse({ llm: { modelId: "m".repeat(201) } }),
    ).toThrow();
  });

  it("stores an optional, trimmed voiceId with the capability (FR-PROVIDER-004)", () => {
    const parsed = capabilitiesJsonSchema.parse({
      tts: { modelId: "gpt-4o-mini-tts", voiceId: "  nova  " },
    });
    expect(parsed.tts?.voiceId).toBe("nova");
    // Existing rows have no voice setting and stay valid.
    expect(capabilitiesJsonSchema.parse({ tts: { modelId: "tts-1" } }).tts?.voiceId).toBeUndefined();
  });

  it("rejects a blank or over-long voiceId", () => {
    expect(() => capabilitiesJsonSchema.parse({ tts: { modelId: "m", voiceId: "  " } })).toThrow();
    expect(() =>
      capabilitiesJsonSchema.parse({ tts: { modelId: "m", voiceId: "v".repeat(201) } }),
    ).toThrow();
  });
});

describe("providerConfigInputSchema", () => {
  const base = {
    providerType: "custom",
    providerName: "my-endpoint",
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    capabilities: { llm: { modelId: "gpt-4o" } },
  };

  it("rejects an empty capabilities map", () => {
    expect(() => providerConfigInputSchema.parse({ ...base, capabilities: {} })).toThrow();
  });

  it("rejects unknown fields (strict contract for API boundaries)", () => {
    expect(() => providerConfigInputSchema.parse({ ...base, voice: "x" })).toThrow();
  });

  it("rejects a provider name beyond the VARCHAR(120) limit", () => {
    expect(() =>
      providerConfigInputSchema.parse({ ...base, providerName: "p".repeat(121) }),
    ).toThrow();
  });

  it("rejects an apiKey beyond the 4096-character cap", () => {
    expect(() =>
      providerConfigInputSchema.parse({ ...base, apiKey: "k".repeat(4097) }),
    ).toThrow();
  });
});

describe("validateProviderTarget (target rules independent of capabilities)", () => {
  it("validates the same target rules as create/update, usable before a row exists", () => {
    expect(
      validateProviderTarget({ providerType: "preset", providerName: "openai" }).normalizedBaseUrl,
    ).toBeNull();
    expect(
      validateProviderTarget({
        providerType: "custom",
        providerName: "my-endpoint",
        baseUrl: "  https://API.Example.COM/v1  ",
      }).normalizedBaseUrl,
    ).toBe("https://api.example.com/v1");
    try {
      validateProviderTarget({
        providerType: "custom",
        providerName: "openai",
        baseUrl: "https://api.example.com/v1",
      });
      expect.unreachable("preset names are reserved");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("reserved_preset_name");
    }
  });

  it("reserves preset names case-insensitively for custom rows", () => {
    for (const name of ["ElevenLabs", "OPENAI", "Fish-Audio", "  google  "]) {
      expect(() =>
        validateProviderTarget({
          providerType: "custom",
          providerName: name,
          baseUrl: "https://api.example.com/v1",
        }),
      ).toThrowError(expect.objectContaining({ code: "reserved_preset_name" }));
    }
    // An unrelated custom label is still allowed.
    expect(
      validateProviderTarget({
        providerType: "custom",
        providerName: "My ElevenLabs Relay",
        baseUrl: "https://api.example.com/v1",
      }).normalizedBaseUrl,
    ).toBe("https://api.example.com/v1");
  });
});

describe("validateProviderRules", () => {
  it("accepts a preset that declares the requested capabilities", () => {
    const rules = validateProviderRules({
      providerType: "preset",
      providerName: "openai",
      capabilities: { asr: { modelId: "whisper-1" }, llm: { modelId: "gpt-4o" } },
    });
    expect(rules.normalizedBaseUrl).toBeNull();
  });

  it("accepts a preset serving the scorer capability it declares", () => {
    const rules = validateProviderRules({
      providerType: "preset",
      providerName: "openai",
      capabilities: { scorer: { modelId: "gpt-4o-mini" } },
    });
    expect(rules.normalizedBaseUrl).toBeNull();
  });

  it("rejects a tts-only preset used for the scorer capability", () => {
    try {
      validateProviderRules({
        providerType: "preset",
        providerName: "elevenlabs",
        capabilities: { scorer: { modelId: "x" } },
      });
      expect.unreachable("tts-only presets cannot serve scorer");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("capability_not_supported");
    }
  });

  it("rejects an unknown preset name", () => {
    try {
      validateProviderRules({
        providerType: "preset",
        providerName: "does-not-exist",
        capabilities: { llm: { modelId: "x" } },
      });
      expect.unreachable("unknown preset must be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderConfigError);
      expect((error as ProviderConfigError).code).toBe("unknown_preset");
    }
  });

  it("accepts a preset used for a capability it declares (openai+tts)", () => {
    // ADR-030 was amended so OpenAI is an official TTS preset: tts is a
    // declared capability and must be accepted.
    expect(() =>
      validateProviderRules({
        providerType: "preset",
        providerName: "openai",
        capabilities: { tts: { modelId: "gpt-4o-mini-tts" } },
      }),
    ).not.toThrow();
  });

  it("accepts Google TTS only for the two approved native Gemini models", () => {
    expect(() =>
      validateProviderRules({
        providerType: "preset",
        providerName: "google",
        capabilities: { tts: { modelId: "gemini-3.8-flash-tts", voiceId: "Kore" } },
      }),
    ).not.toThrow();
    expect(() =>
      validateProviderRules({
        providerType: "preset",
        providerName: "google",
        capabilities: { tts: { modelId: "gemini-3.8-flash-lite-tts" } },
      }),
    ).not.toThrow();
    try {
      validateProviderRules({
        providerType: "preset",
        providerName: "google",
        capabilities: { tts: { modelId: "gemini-tts-2.5-flash-preview" } },
      });
      expect.unreachable("an unsupported Google TTS model must fail closed");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("capability_not_supported");
    }
  });

  it("rejects a preset used for a capability it does not declare (deepseek+asr)", () => {
    try {
      validateProviderRules({
        providerType: "preset",
        providerName: "deepseek",
        capabilities: { asr: { modelId: "x" } },
      });
      expect.unreachable("deepseek only serves llm+scorer in the registry");
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderConfigError);
      expect((error as ProviderConfigError).code).toBe("capability_not_supported");
    }
  });

  it("rejects a preset row that carries its own Base URL", () => {
    try {
      validateProviderRules({
        providerType: "preset",
        providerName: "openai",
        baseUrl: "https://api.openai.com/v1",
        capabilities: { llm: { modelId: "gpt-4o" } },
      });
      expect.unreachable("presets must not carry a Base URL");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("invalid_input");
    }
  });

  it("rejects a custom endpoint shadowing a reserved preset name", () => {
    try {
      validateProviderRules({
        providerType: "custom",
        providerName: "openai",
        baseUrl: "https://api.example.com/v1",
        capabilities: { llm: { modelId: "gpt-4o" } },
      });
      expect.unreachable("preset names are reserved");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("reserved_preset_name");
    }
  });

  it("rejects a custom endpoint without a Base URL", () => {
    try {
      validateProviderRules({
        providerType: "custom",
        providerName: "my-endpoint",
        capabilities: { llm: { modelId: "gpt-4o" } },
      });
      expect.unreachable("custom requires a Base URL");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("invalid_input");
    }
  });

  it("normalises a custom Base URL and rejects blocked destinations", () => {
    const rules = validateProviderRules({
      providerType: "custom",
      providerName: "my-endpoint",
      baseUrl: "  https://API.Example.COM/v1  ",
      capabilities: { llm: { modelId: "gpt-4o" } },
    });
    expect(rules.normalizedBaseUrl).toBe("https://api.example.com/v1");

    try {
      validateProviderRules({
        providerType: "custom",
        providerName: "my-endpoint",
        baseUrl: "http://127.0.0.1:8080/v1",
        capabilities: { llm: { modelId: "gpt-4o" } },
      });
      expect.unreachable("loopback destinations must be rejected");
    } catch (error) {
      expect((error as ProviderConfigError).code).toBe("invalid_base_url");
    }
  });
});

describe("error taxonomy", () => {
  it("keeps provider config errors distinct from crypto errors", () => {
    const configError = new ProviderConfigError("not_found", "missing");
    const cryptoError = new ProviderCryptoError("decrypt_failed", "tampered");
    expect(configError.name).toBe("ProviderConfigError");
    expect(cryptoError.name).toBe("ProviderCryptoError");
    expect(configError.code).toBe("not_found");
    expect(cryptoError.code).toBe("decrypt_failed");
  });
});

describe("enablement gate (FR-PROVIDER-006: a failed test prevents enabling)", () => {
  it("refuses to enable a configuration whose capability probe failed", () => {
    expect(() => assertEnablementAllowed("invalid", true)).toThrowError(ProviderConfigError);
    expect(() => assertEnablementAllowed("invalid", true)).toThrowError(/probe/i);
  });

  it("allows enabling valid and unvalidated configurations, and disabling any", () => {
    expect(() => assertEnablementAllowed("valid", true)).not.toThrow();
    expect(() => assertEnablementAllowed("unvalidated", true)).not.toThrow();
    expect(() => assertEnablementAllowed("invalid", false)).not.toThrow();
  });
});

describe("shared capability selection (resolver + UI indicator)", () => {
  const candidate = (
    id: string,
    capabilities: Record<string, { modelId: string }>,
    credentialStatus: string,
  ): SelectionCandidate => ({
    userProviderConfigurationId: id,
    capabilitiesJson: capabilities,
    credentialStatus,
  });
  const summary = (c: SelectionCandidate): ProviderConfigSummary => ({
    userProviderConfigurationId: c.userProviderConfigurationId,
    providerType: "custom",
    providerName: c.userProviderConfigurationId,
    baseUrl: null,
    capabilities: c.capabilitiesJson as ProviderConfigSummary["capabilities"],
    credentialStatus: "unvalidated",
    isEnabled: true,
    resolvedFor: [],
    configurationVersion: 1,
    updatedAt: "2026-11-20T00:00:00.000Z",
  });

  it("filters an invalid dedicated realtime row before building the dedicated pool", () => {
    const rows = [
      candidate("broken-realtime", { realtime: { modelId: "gemini-live" } }, "invalid"),
      candidate(
        "working-mixed",
        { realtime: { modelId: "gemini-live" }, llm: { modelId: "gpt-4o" } },
        "valid",
      ),
    ];
    expect(pickServingRow(rows, "realtime", "realtime")?.userProviderConfigurationId).toBe(
      "working-mixed",
    );
  });

  it("keeps dedicated-row precedence for a validated realtime row", () => {
    const rows = [
      candidate("valid-realtime", { realtime: { modelId: "gemini-live" } }, "valid"),
      candidate(
        "working-mixed",
        { realtime: { modelId: "gemini-live" }, llm: { modelId: "gpt-4o" } },
        "valid",
      ),
    ];
    expect(pickServingRow(rows, "realtime", "realtime")?.userProviderConfigurationId).toBe(
      "valid-realtime",
    );
  });

  it("custom TTS routing ignores a newer unvalidated dedicated row in favour of a validated mixed row", () => {
    // Exact review pattern: the mixed row is validated for realtime/asr/llm/
    // tts; the newer dedicated tts row was never probed. Readiness accepts the
    // mixed row, so outbound routing and the indicator must not shadow it.
    const rows = [
      candidate("newer-dedicated-tts", { tts: { modelId: "unvalidated-tts" } }, "unvalidated"),
      candidate(
        "validated-mixed",
        {
          realtime: { modelId: "gemini-live" },
          asr: { modelId: "asr-1" },
          llm: { modelId: "llm-1" },
          tts: { modelId: "validated-tts" },
        },
        "valid",
      ),
    ];
    expect(pickServingRow(rows, "tts", "custom")?.userProviderConfigurationId).toBe(
      "validated-mixed",
    );
    const annotated = withResolvedFor(rows.map(summary), rows, "custom");
    expect(annotated.find((row) => row.resolvedFor.includes("tts"))?.userProviderConfigurationId).toBe(
      "validated-mixed",
    );
  });

  it("requireValidated rejects an unvalidated row even as the only enabled row in mode-agnostic selection", () => {
    const rows = [
      candidate("only-tts", { tts: { modelId: "tts-1" } }, "unvalidated"),
    ];
    // Default mode-agnostic selection accepts it (the pre-existing behaviour
    // that composed lookups must not rely on); the explicit option must not.
    expect(pickServingRow(rows, "tts", null)?.userProviderConfigurationId).toBe("only-tts");
    expect(pickServingRow(rows, "tts", null, { requireValidated: true })).toBeNull();
  });

  it("requireValidated prefers a validated serving row and leaves custom mode unchanged", () => {
    const rows = [
      candidate("newer-unvalidated", { tts: { modelId: "new" } }, "unvalidated"),
      candidate("validated", { tts: { modelId: "valid" } }, "valid"),
    ];
    expect(
      pickServingRow(rows, "tts", null, { requireValidated: true })
        ?.userProviderConfigurationId,
    ).toBe("validated");
    // Plain custom-mode rules already reject unvalidated rows and are unchanged.
    expect(pickServingRow(rows, "tts", "custom")?.userProviderConfigurationId).toBe(
      "validated",
    );
    expect(pickServingRow(rows.slice(0, 1), "tts", "custom")).toBeNull();
  });

  it("keeps scorer resolvable in custom mode without a validated credential", () => {
    const rows = [
      candidate("scorer-only", { scorer: { modelId: "judge" } }, "unvalidated"),
      candidate("valid-llm", { llm: { modelId: "llm-1" } }, "valid"),
    ];
    expect(pickServingRow(rows, "scorer", "custom")?.userProviderConfigurationId).toBe(
      "scorer-only",
    );
  });

  it("attaches the server's pick to the matching summary for the active selector", () => {
    // Resolver input is always newest first (see pickServingRow's contract).
    const rows = [
      candidate("newer-llm", { llm: { modelId: "gpt-4o-mini" } }, "valid"),
      candidate("older-llm", { llm: { modelId: "gpt-4o" } }, "valid"),
    ];
    const annotated = withResolvedFor(rows.map(summary), rows, "custom");
    expect(annotated.find((row) => row.resolvedFor.includes("llm"))?.userProviderConfigurationId).toBe(
      "newer-llm",
    );
  });
});
