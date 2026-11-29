import { describe, expect, it } from "vitest";
import { scopeModelsToCapability } from "./model-capability";

const ASR_CATALOGUE = [
  { modelId: "gpt-transcribe" },
  { modelId: "gpt-live-transcribe" },
  { modelId: "whisper-1", note: "Deprecated" },
];

describe("scopeModelsToCapability", () => {
  it("keeps only discovered models registered for the selected capability", () => {
    const result = scopeModelsToCapability(
      ["gpt-transcribe", "gpt-6-astra", "tts-1", "gpt-live-transcribe"],
      ASR_CATALOGUE,
      "asr",
      "preset",
    );

    expect(result).toEqual({
      models: ["gpt-transcribe", "gpt-live-transcribe"],
      source: "discovery",
    });
  });

  it("deduplicates discovery results", () => {
    const result = scopeModelsToCapability(
      ["gpt-transcribe", "gpt-transcribe"],
      ASR_CATALOGUE,
      "asr",
      "preset",
    );

    expect(result.models).toEqual(["gpt-transcribe"]);
  });

  it("falls back to the capability catalogue when no discovered model matches", () => {
    const result = scopeModelsToCapability(
      ["gpt-6-astra", "tts-1"],
      ASR_CATALOGUE,
      "asr",
      "preset",
    );

    expect(result.source).toBe("catalogue");
    expect(result.models).toEqual([
      "gpt-transcribe",
      "gpt-live-transcribe",
      "whisper-1",
    ]);
    expect(result.note).toContain("does not include a model registered for asr");
  });

  it("fails closed for a preset with no catalogue entry for the capability", () => {
    const result = scopeModelsToCapability(["gpt-6-astra"], [], "tts", "preset");

    expect(result).toEqual({
      models: [],
      source: "catalogue",
      note: expect.stringContaining("No approved model is registered for tts"),
    });
  });

  it("shows custom endpoint models unfiltered but requires capability validation", () => {
    const result = scopeModelsToCapability(
      ["model-a", "model-b", "model-a"],
      [],
      "llm",
      "custom",
    );

    expect(result.models).toEqual(["model-a", "model-b"]);
    expect(result.source).toBe("discovery");
    expect(result.note).toContain("capability test must pass");
  });
});
