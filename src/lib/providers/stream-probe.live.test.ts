import { describe, expect, it } from "vitest";
import { encodeMsgpack } from "./msgpack";
import { fishTtsFrameVerdict, googleLiveFrameVerdict } from "./probe";
import { probeWebSocketSession } from "./stream-probe";

/**
 * Live network probes, opt-in only. The normal suite exercises the probe
 * boundary with fake sockets; this file proves the real provider wires when a
 * developer explicitly sets LIVE_PROVIDER_PROBES=1 and the matching key.
 */
const live = process.env.LIVE_PROVIDER_PROBES === "1";

describe.skipIf(!live)("live streaming provider probes", () => {
  it(
    "accepts the Gemini Live setup frame for the configured transcription model",
    async () => {
      const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      expect(apiKey, "GOOGLE_GENERATIVE_AI_API_KEY is required").toBeTruthy();
      const modelId = process.env.LIVE_GOOGLE_ASR_MODEL ?? "gemini-3.5-transcribe-live";
      const result = await probeWebSocketSession({
        url: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(apiKey!)}`,
        openFrame: JSON.stringify({
          setup: {
            model: modelId.startsWith("models/") ? modelId : `models/${modelId}`,
            generationConfig: { responseModalities: ["TEXT"] },
            inputAudioTranscription: {},
          },
        }),
        awaitServerFrame: true,
        classifyFrame: googleLiveFrameVerdict,
        timeoutMs: 20_000,
      });
      expect(result.ok).toBe(true);
    },
    25_000,
  );

  it(
    "accepts the Fish Audio live TTS start frame for the free model",
    async () => {
      const apiKey = process.env.FISH_AUDIO_API_KEY;
      expect(apiKey, "FISH_AUDIO_API_KEY is required").toBeTruthy();
      const modelId = process.env.LIVE_FISH_TTS_MODEL ?? "s2.1-pro-free";
      const result = await probeWebSocketSession({
        url: "wss://api.fish.audio/v1/tts/live",
        headers: { authorization: `Bearer ${apiKey}`, model: modelId },
        // Fish only synthesises after text + flush; mirroring the runtime
        // wire is what makes the first `audio` frame arrive.
        openFrames: [
          encodeMsgpack({
            event: "start",
            request: { text: "", format: "pcm", sample_rate: 24_000, latency: "low" },
          }),
          encodeMsgpack({ event: "text", text: "ping" }),
          encodeMsgpack({ event: "flush" }),
        ],
        awaitServerFrame: true,
        classifyFrame: fishTtsFrameVerdict,
        timeoutMs: 25_000,
      });
      expect(result.ok).toBe(true);
    },
    30_000,
  );
});
