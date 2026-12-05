import { describe, expect, it } from "vitest";
import { pickServingRow, type ProviderConfigSummary } from "@/lib/providers/config";
import { buildRealtimeLaunchInput, plannerRuntimeMode, selectRuntime } from "./runtime";

function row(
  providerName: string,
  capabilities: Record<string, { modelId: string }>,
  overrides: Partial<ProviderConfigSummary> = {},
): ProviderConfigSummary {
  return {
    userProviderConfigurationId: providerName,
    providerType: "preset",
    providerName,
    baseUrl: null,
    capabilities,
    credentialStatus: "valid",
    isEnabled: true,
    resolvedFor: [],
    configurationVersion: 1,
    updatedAt: "2026-11-20T00:00:00.000Z",
    ...overrides,
  };
}

/** A fully ready custom account: all three capabilities validated. */
function readyCustomRows(): ProviderConfigSummary[] {
  return [
    row("speech-input", { asr: { modelId: "asr-1" } }),
    row("openrouter", { llm: { modelId: "baidu/ernie-5.5-flash-preview:free" } }),
    row("fish-audio", { tts: { modelId: "s3-pro-free" } }),
  ];
}

describe("selectRuntime (ADR-006 mutually exclusive runtimes)", () => {
  it("chooses the realtime path when only a realtime agent is configured", () => {
    const result = selectRuntime([
      row("google", { realtime: { modelId: "gemini-3.8-live-extended-thinking" } }),
    ]);
    expect(result).toMatchObject({
      mode: "realtime",
      ready: true,
      servingProvider: "google",
    });
    expect(result.requiredCapabilities).toEqual([]);
  });

  it("does not require ASR/LLM/TTS when realtime is configured, even if custom rows are missing", () => {
    const result = selectRuntime([
      row("google", { realtime: { modelId: "gemini-3.8-live" } }),
      row("smoke", { asr: { modelId: "x" } }, { credentialStatus: "unvalidated" }),
    ]);
    expect(result.mode).toBe("realtime");
    expect(result.ready).toBe(true);
  });

  it("uses the custom path only when no realtime row exists and all three are valid", () => {
    const result = selectRuntime(readyCustomRows());
    expect(result).toMatchObject({ mode: "custom", ready: true, servingProvider: "openrouter" });
    expect(result.requiredCapabilities).toEqual([]);
  });

  it("reports every missing custom capability, not just the LLM", () => {
    const result = selectRuntime([
      row("fish", { tts: { modelId: "s3-pro-free" } }),
      row("scorer", { scorer: { modelId: "gpt" } }),
    ]);
    expect(result).toMatchObject({ mode: "custom", ready: false });
    expect(result.requiredCapabilities).toEqual(["asr", "llm"]);
  });

  it("is not ready when TTS is missing, even with ASR and LLM valid", () => {
    const result = selectRuntime(readyCustomRows().filter((entry) => !entry.capabilities.tts));
    expect(result).toMatchObject({ mode: "custom", ready: false });
    expect(result.requiredCapabilities).toEqual(["tts"]);
  });

  it("is not ready when ASR is unvalidated", () => {
    const result = selectRuntime(
      readyCustomRows().map((entry) =>
        entry.capabilities.asr
          ? { ...entry, credentialStatus: "unvalidated" as const }
          : entry,
      ),
    );
    expect(result).toMatchObject({ mode: "custom", ready: false, servingProvider: "openrouter" });
    expect(result.requiredCapabilities).toEqual(["asr"]);
  });

  it("is not ready when the LLM is unvalidated", () => {
    const result = selectRuntime(
      readyCustomRows().map((entry) =>
        entry.capabilities.llm
          ? { ...entry, credentialStatus: "unvalidated" as const }
          : entry,
      ),
    );
    expect(result).toMatchObject({ mode: "custom", ready: false });
    expect(result.requiredCapabilities).toEqual(["llm"]);
  });

  it("prefers a validated provider over an older unvalidated one", () => {
    const result = selectRuntime([
      ...readyCustomRows().filter((entry) => !entry.capabilities.llm),
      row("old-dummy", { llm: { modelId: "dummy" } }, { credentialStatus: "unvalidated" }),
      row("OpenRouter Free", { llm: { modelId: "free-model" } }, { credentialStatus: "valid" }),
    ]);
    expect(result.servingProvider).toBe("OpenRouter Free");
  });

  it("reports no runtime when nothing is configured", () => {
    expect(selectRuntime([])).toMatchObject({ mode: "none", ready: false });
  });

  it("honours the explicitly active mode when both runtimes have saved rows", () => {
    const rows = [
      row("google", { realtime: { modelId: "gemini-3.8-live-extended-thinking" } }),
      row("OpenRouter Free", { llm: { modelId: "free-llm" } }),
    ];
    expect(selectRuntime(rows, "custom")).toMatchObject({
      mode: "custom",
      ready: false, // LLM alone no longer launches custom mode
      servingProvider: "OpenRouter Free",
    });
    expect(selectRuntime(rows, "realtime")).toMatchObject({
      mode: "realtime",
      servingProvider: "google",
    });
  });

  it("launches every worker-supported realtime provider but not Fish Audio", () => {
    expect(
      selectRuntime([row("openai", { realtime: { modelId: "gpt-live-1.1" } })]),
    ).toMatchObject({ mode: "realtime", ready: true, servingProvider: "openai" });
    expect(
      selectRuntime([row("elevenlabs", { realtime: { modelId: "eleven_realtime_v1_mini" } })]),
    ).toMatchObject({ mode: "realtime", ready: true, servingProvider: "elevenlabs" });
    expect(
      selectRuntime([row("fish-audio", { realtime: { modelId: "fish-live-3" } })]),
    ).toMatchObject({ mode: "none", ready: false, row: null });
  });

  it("does not launch a realtime session on an unvalidated credential", () => {
    const result = selectRuntime([
      row("google", { realtime: { modelId: "gemini-3.8-live-extended-thinking" } }, {
        credentialStatus: "unvalidated",
      }),
    ]);
    expect(result).toMatchObject({ mode: "realtime", ready: false });
  });

  it("reports no runtime when the active mode has no configuration", () => {
    const rows = [row("google", { realtime: { modelId: "gemini-3.8-live-extended-thinking" } })];
    expect(selectRuntime(rows, "custom")).toMatchObject({ mode: "none", ready: false });
  });

  it("keeps an explicit realtime request in realtime mode when no realtime row is admitted", () => {
    // Falling through to the custom planner showed the ASR/LLM/TTS setup error
    // even though the account asked for the native realtime agent.
    const result = selectRuntime(readyCustomRows(), "realtime");
    expect(result).toMatchObject({
      mode: "realtime",
      ready: false,
      servingProvider: null,
      row: null,
    });
  });

  it("prefers a dedicated realtime row over a mixed row, matching outbound routing", () => {
    const rows = [
      row("openai", {
        realtime: { modelId: "mixed-live" },
        llm: { modelId: "mixed-llm" },
      }),
      row("google", { realtime: { modelId: "gemini-live" } }),
    ];
    expect(selectRuntime(rows, "realtime")).toMatchObject({
      mode: "realtime",
      ready: true,
      servingProvider: "google",
    });
  });

  it("agrees with outbound routing when an unvalidated dedicated TTS row shadows a validated mixed row", () => {    // A newer unvalidated dedicated row used to win outbound TTS while
    // readiness selected the validated mixed row. Both must pick the same row.
    const rows = [
      row("newer-dedicated-tts", { tts: { modelId: "unvalidated-tts" } }, {
        credentialStatus: "unvalidated",
      }),
      row("validated-mixed", {
        realtime: { modelId: "gemini-live" },
        asr: { modelId: "asr-1" },
        llm: { modelId: "llm-1" },
        tts: { modelId: "validated-tts" },
      }),
    ];
    const selection = selectRuntime(rows, "custom");
    expect(selection).toMatchObject({
      mode: "custom",
      ready: true,
      requiredCapabilities: [],
    });
    const serving = pickServingRow(
      rows.map((candidate) => ({
        userProviderConfigurationId: candidate.userProviderConfigurationId,
        capabilitiesJson: candidate.capabilities,
        credentialStatus: candidate.credentialStatus,
      })),
      "tts",
      "custom",
    );
    expect(serving?.userProviderConfigurationId).toBe("validated-mixed");
  });
});

describe("plannerRuntimeMode", () => {
  it("follows the resolved runtime when a legacy account has no stored mode", () => {
    const runtime = selectRuntime(readyCustomRows(), null);
    expect(runtime.mode).toBe("custom");
    // The generate page used to check activeMode === "custom" (null here) and
    // rendered the realtime planner even though selectRuntime chose custom.
    expect(plannerRuntimeMode(runtime.mode)).toBe("custom");
  });

  it("maps realtime and none to the realtime planner", () => {
    expect(plannerRuntimeMode("realtime")).toBe("realtime");
    expect(plannerRuntimeMode("none")).toBe("realtime");
  });
});

describe("buildRealtimeLaunchInput", () => {
  it("launches a realtime interview without requiring custom ASR/LLM/TTS rows", () => {
    expect(
      buildRealtimeLaunchInput("11111111-1111-4111-8111-111111111111", "rigorous"),
    ).toEqual({
      jobRole: "General practice",
      jobDescription: undefined,
      categoryId: "11111111-1111-4111-8111-111111111111",
      evaluationMode: "rigorous",
      runtimeMode: "preset_realtime",
    });
  });
});
