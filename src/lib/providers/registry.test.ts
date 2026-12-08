import { describe, expect, it } from "vitest";
import { CAPABILITIES, getPresetAdapter, PRESET_ADAPTERS, PRESET_MODEL_LIST_WIRES, PRESET_MODEL_SUGGESTIONS } from "./registry";
import { evaluateBaseUrl } from "./ssrf";

describe("provider adapter registry", () => {
  it("has unique stable provider names", () => {
    const names = PRESET_ADAPTERS.map((preset) => preset.providerName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("declares only approved capabilities", () => {
    for (const preset of PRESET_ADAPTERS) {
      for (const capability of preset.capabilities) {
        expect(CAPABILITIES).toContain(capability);
      }
    }
  });

  it("every preset Base URL passes the SSRF guard", () => {
    for (const preset of PRESET_ADAPTERS) {
      expect(evaluateBaseUrl(preset.defaultBaseUrl)).toMatchObject({ ok: true });
    }
  });

  it("resolves presets by providerName", () => {
    expect(getPresetAdapter("openai")?.defaultBaseUrl).toBe(
      "https://api.openai.com/v1",
    );
    expect(getPresetAdapter("does-not-exist")).toBeUndefined();
  });

  it("implements the complete ADR-030 preset set", () => {
    expect(PRESET_ADAPTERS.map((preset) => preset.providerName)).toEqual([
      "openai",
      "anthropic",
      "google",
      "elevenlabs",
      "fish-audio",
      "deepseek",
      "zai-glm",
      "qwen",
    ]);
  });

  it("OpenAI-protocol LLM presets serve llm + scorer only with verified base URLs", () => {
    for (const [name, baseUrl] of [
      ["deepseek", "https://api.deepseek.com"],
      ["zai-glm", "https://api.z.ai/api/paas/v4"],
      ["qwen", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"],
    ] as const) {
      const preset = getPresetAdapter(name);
      expect(preset?.defaultBaseUrl).toBe(baseUrl);
      expect(preset?.capabilities).toEqual(["llm", "scorer"]);
    }
  });

  it("declares the realtime capability on the native realtime agent presets (register Option A)", () => {
    expect(CAPABILITIES).toContain("realtime");
    expect(getPresetAdapter("openai")?.capabilities).toContain("realtime");
    expect(getPresetAdapter("google")?.capabilities).toContain("realtime");
    expect(getPresetAdapter("elevenlabs")?.capabilities).toContain("realtime");
    for (const preset of PRESET_ADAPTERS) {
      if (
        preset.providerName === "openai" ||
        preset.providerName === "google" ||
        preset.providerName === "elevenlabs"
      ) {
        continue;
      }
      expect(preset.capabilities, preset.providerName).not.toContain("realtime");
    }
  });

  it("registers the native list-model wire override for the google preset", () => {
    expect(PRESET_MODEL_LIST_WIRES["google"]).toEqual({
      path: "/v1beta/models",
      auth: "x-goog-api-key",
      format: "google-v1beta",
    });
    // Presets without an override use the OpenAI-shaped GET /models.
    expect(PRESET_MODEL_LIST_WIRES["openai"]).toBeUndefined();
  });

  it("suggests the current Fish Audio S3 Pro TTS and batch transcription models", () => {
    const fish = PRESET_MODEL_SUGGESTIONS["fish-audio"];
    const tts = (fish.tts ?? []).map((model) => model.modelId);
    const asr = (fish.asr ?? []).map((model) => model.modelId);

    expect(tts).toContain("s3-pro");
    expect(tts).toContain("s3-pro-free");
    // Reinstated: Fish still serves this free tier on the live socket without
    // billing, and it answers in well under a second (measured 6 Dec 2026).
    expect(tts).toContain("s2.1-pro-free");
    expect(asr).toContain("transcribe-2-pro");
    // The WSS-only model has no runtime ASR adapter yet, so it must not be
    // offered as a capability choice that would fail at interview time.
    expect(asr).not.toContain("transcribe-stream-2");
  });
});
