import { describe, expect, it } from "vitest";
import { AIMIS_ELEVENLABS_REALTIME_MODEL_ID } from "@/lib/utils/constants";
import {
  applyRealtimeModelRules,
  isRealtimeRoomProvider,
  realtimeModelFor,
  realtimeRoomProviderFor,
  realtimeRoomUnavailableReason,
} from "./realtime-models";

describe("admin-fixed realtime models", () => {
  it("exposes only researched realtime model IDs, free-tier first", () => {
    expect(realtimeModelFor("google")).toBe("gemini-3.8-live-extended-thinking");
    expect(realtimeModelFor("openai")).toBe("gpt-live-1.1");
    expect(realtimeModelFor("elevenlabs")).toBe("eleven_realtime_v1_mini");
    expect(realtimeModelFor("fish-audio")).toBeNull();
  });

  it("marks only providers the Node LiveKit worker can actually run", () => {
    expect(isRealtimeRoomProvider("google")).toBe(true);
    expect(isRealtimeRoomProvider("openai")).toBe(true);
    expect(isRealtimeRoomProvider("elevenlabs")).toBe(true);
    // Fish's LiveKit support is a Python STT+TTS cascade, not a realtime model.
    expect(isRealtimeRoomProvider("fish-audio")).toBe(false);
    expect(isRealtimeRoomProvider("anthropic")).toBe(false);
  });

  it("explains why Fish Audio cannot launch a room", () => {
    expect(realtimeRoomUnavailableReason("fish-audio")).toMatch(/Python STT\+TTS cascade/);
    expect(realtimeRoomUnavailableReason("google")).toBeNull();
  });

  it("resolves custom rows by canonical host and rejects unknown hosts", () => {
    expect(realtimeRoomProviderFor("my-gemini", "https://generativelanguage.googleapis.com")).toBe(
      "google",
    );
    expect(realtimeRoomProviderFor("my-elevenlabs", "https://api.elevenlabs.io")).toBe(
      "elevenlabs",
    );
    expect(realtimeRoomProviderFor("my-openai-proxy", "https://api.openai.com/v1")).toBe("openai");
    // A Fish-shaped custom row must not be misread as an OpenAI-compatible
    // realtime wire.
    expect(realtimeRoomProviderFor("fish-byok", "https://api.fish.audio")).toBeNull();
    expect(isRealtimeRoomProvider("fish-byok", "https://api.fish.audio")).toBe(false);
  });

  it("keeps the ElevenLabs entry pinned to the shared admin constant", () => {
    // Sourcing the entry from the shared constant keeps the catalogue, the
    // token minter and the wire in lockstep.
    expect(realtimeModelFor("elevenlabs")).toBe(AIMIS_ELEVENLABS_REALTIME_MODEL_ID);
  });

  it("overrides a user-supplied realtime model with the admin-fixed ID", () => {
    const result = applyRealtimeModelRules(
      { realtime: { modelId: "user-invented-model" } },
      "google",
    );
    expect(result.realtime?.modelId).toBe("gemini-3.8-live-extended-thinking");
    const eleven = applyRealtimeModelRules(
      { realtime: { modelId: "user-invented-model" } },
      "elevenlabs",
    );
    expect(eleven.realtime?.modelId).toBe("eleven_realtime_v1_mini");
  });

  it("refuses realtime configurations for providers with no verified model", () => {
    expect(() =>
      applyRealtimeModelRules({ realtime: { modelId: "anything" } }, "fish-audio"),
    ).toThrow(/not available/i);
  });

  it("leaves custom capabilities untouched", () => {
    const caps = { llm: { modelId: "baidu/ernie-5.5-flash-preview:free" } };
    expect(applyRealtimeModelRules(caps, "google")).toEqual(caps);
  });
});
