import { describe, expect, it, vi } from "vitest";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import {
  assertTtsWireSupported,
  synthesizeSpeech,
  TtsError,
  type TtsRoute,
} from "./tts";

/**
 * Hermetic tests for the provider-aware interviewer voice adapter
 * (TT-9/TT-26; ADR-0005/006, ADR-030). Each wire is asserted
 * against a mock fetch: exact endpoint, credential header (key only there,
 * never in errors), and the EXACT configured model id in every request.
 */
const fishRoute: TtsRoute = {
  providerName: "fish-audio",
  providerType: "preset",
  baseUrl: "https://api.fish.audio",
  modelId: "s3-pro-free",
  apiKey: "sk-secret",
};

const openAiRoute: TtsRoute = {
  providerName: "openai",
  providerType: "preset",
  baseUrl: "https://api.openai.com/v1",
  modelId: "gpt-4o-mini-tts",
  apiKey: "sk-tts-secret",
};

const googleRoute: TtsRoute = {
  providerName: "google",
  providerType: "preset",
  baseUrl: "https://generativelanguage.googleapis.com",
  modelId: "gemini-3.8-flash-tts",
  apiKey: "goog-tts-secret",
};

const elevenRoute: TtsRoute = {
  providerName: "elevenlabs",
  providerType: "preset",
  baseUrl: "https://api.elevenlabs.io",
  modelId: "eleven_v3",
  apiKey: "xi-tts-secret",
};

function mockFetch(response: { ok: boolean; status: number; bytes?: Uint8Array }) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({
      url: String(input),
      headers,
      body: typeof init?.body === "string" ? init.body : "",
    });
    const source = response.bytes ?? new Uint8Array([1, 2, 3]);
    const bytes = new Uint8Array(source.length); // ArrayBuffer-backed for Blob's strict types
    bytes.set(source);
    return new Response(new Blob([bytes]), { status: response.status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("synthesizeSpeech", () => {
  it("always sends the exact configured model in the Fish Audio model header", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    const { bytes, mimeType } = await synthesizeSpeech(fishRoute, "Hello", { fetchImpl });

    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(mimeType).toBe("audio/mpeg"); // Fish native wire returns MP3
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.fish.audio/v1/tts");
    // Omitting the header silently serves the PAID s2.1-pro — never do that.
    expect(calls[0]!.headers["model"]).toBe("s3-pro-free");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer sk-secret");
    expect(JSON.parse(calls[0]!.body)).toEqual({
      text: "Hello",
      format: "mp3",
    });
  });

  it("openai preset: OpenAI-compatible /audio/speech with Bearer key and exact model", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    await synthesizeSpeech(openAiRoute, "Hi there", { fetchImpl });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/audio/speech");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer sk-tts-secret");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      model: "gpt-4o-mini-tts",
      input: "Hi there",
      voice: "alloy",
      response_format: "mp3",
    });
  });

  it("google preset: native Interactions wire with the exact model and chosen voice", async () => {
    const audio = new Uint8Array([4, 5, 6]);
    const payload = {
      steps: [
        { type: "model_output", content: [{ type: "audio", data: Buffer.from(audio).toString("base64") }] },
      ],
    };
    const { fetchImpl, calls } = mockFetch({
      ok: true,
      status: 200,
      bytes: new TextEncoder().encode(JSON.stringify(payload)),
    });

    const { bytes, mimeType } = await synthesizeSpeech(
      { ...googleRoute, voiceId: "Zephyr" },
      "Good morning",
      { fetchImpl },
    );

    expect(Array.from(bytes)).toEqual([4, 5, 6]);
    expect(mimeType).toBe("audio/wav"); // Gemini's unary audio is WAV, not MP3
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("goog-tts-secret");
    const body = JSON.parse(calls[0]!.body);
    expect(body.model).toBe("gemini-3.8-flash-tts");
    expect(body.response_format).toEqual({ type: "audio" });
    expect(body.input[0].content[0]).toEqual({
      type: "text",
      text: "Good morning",
      annotations: [{ type: "speech_metadata", style: "cheerful and friendly" }],
    });
    expect(body.generation_config).toEqual({ speech_config: [{ voice: "Zephyr" }] });
  });

  it("custom Google canonical-host row with an approved model uses the native Interactions wire", async () => {
    // Same selector as the capability probe (PR #14): a custom row on Google's
    // canonical host, whatever it is named, must synthesise where the probe
    // validated it — never fall through to /audio/speech.
    const audio = new Uint8Array([8, 9, 10]);
    const payload = {
      steps: [{ content: [{ type: "audio", data: Buffer.from(audio).toString("base64") }] }],
    };
    const { fetchImpl, calls } = mockFetch({
      ok: true,
      status: 200,
      bytes: new TextEncoder().encode(JSON.stringify(payload)),
    });
    const route: TtsRoute = {
      providerName: "my-google-relay",
      providerType: "custom",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.8-flash-tts",
      apiKey: "goog-tts-secret",
      voiceId: "Zephyr",
    };

    expect(Array.from((await synthesizeSpeech(route, "Hi", { fetchImpl })).bytes)).toEqual([8, 9, 10]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("goog-tts-secret");
    expect(calls[0]!.headers["authorization"]).toBeUndefined();
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      model: "gemini-3.8-flash-tts",
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: "Zephyr" }] },
    });
  });

  it("dispatch by host, not name: a custom 'ElevenLabs' row on Google's host uses the Gemini wire", async () => {
    // A custom row's name is a label, not executable identity. Name-based
    // routing must apply to presets only, or the probe validates one wire and
    // synthesis sends a differently shaped request (PR #14 review).
    const audio = new Uint8Array([11]);
    const payload = {
      steps: [{ content: [{ type: "audio", data: Buffer.from(audio).toString("base64") }] }],
    };
    const { fetchImpl, calls } = mockFetch({
      ok: true,
      status: 200,
      bytes: new TextEncoder().encode(JSON.stringify(payload)),
    });
    const route: TtsRoute = {
      providerName: "ElevenLabs",
      providerType: "custom",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.8-flash-tts",
      apiKey: "goog-tts-secret",
    };

    const result = await synthesizeSpeech(route, "Hi", { fetchImpl });

    expect(Array.from(result.bytes)).toEqual([11]);
    expect(result.mimeType).toBe("audio/wav");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("goog-tts-secret");
    expect(calls[0]!.headers["xi-api-key"]).toBeUndefined();
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ model: "gemini-3.8-flash-tts" });
  });

  it("custom rows named like a preset but on a generic host keep the OpenAI-compatible wire", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    const route: TtsRoute = {
      providerName: "fish-audio",
      providerType: "custom",
      baseUrl: "https://gw.example/v1",
      modelId: "voice-model",
      apiKey: "sk-secret",
    };

    const result = await synthesizeSpeech(route, "Hi", { fetchImpl });

    expect(result.mimeType).toBe("audio/mpeg");
    expect(calls[0]!.url).toBe("https://gw.example/v1/audio/speech");
    expect(calls[0]!.headers["model"]).toBeUndefined();
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ model: "voice-model", response_format: "mp3" });
  });

  it("builds native Gemini TTS from the Base URL origin, not a configured gateway path", async () => {
    const payload = {
      steps: [{ content: [{ type: "audio", data: Buffer.from([12]).toString("base64") }] }],
    };
    const { fetchImpl, calls } = mockFetch({
      ok: true,
      status: 200,
      bytes: new TextEncoder().encode(JSON.stringify(payload)),
    });
    const route: TtsRoute = {
      providerName: "my-google-relay",
      providerType: "custom",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      modelId: "gemini-3.8-flash-tts",
      apiKey: "goog-tts-secret",
    };

    await synthesizeSpeech(route, "Hi", { fetchImpl });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(calls[0]!.url).not.toContain("/v1beta/openai/v1beta/");
  });

  it("custom Google canonical-host row fails closed for an unapproved TTS model", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    const route: TtsRoute = {
      providerName: "my-google-relay",
      providerType: "custom",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-tts-2.5-flash-preview",
      apiKey: "goog-tts-secret",
    };

    await expect(synthesizeSpeech(route, "Hi", { fetchImpl })).rejects.toMatchObject({
      code: "unsupported_provider",
    });
    expect(calls).toHaveLength(0);
  });

  it("google preset: uses the default voice when none is stored", async () => {
    const payload = {
      steps: [{ content: [{ type: "audio", data: Buffer.from([7]).toString("base64") }] }],
    };
    const { fetchImpl, calls } = mockFetch({
      ok: true,
      status: 200,
      bytes: new TextEncoder().encode(JSON.stringify(payload)),
    });

    await synthesizeSpeech(googleRoute, "Hi", { fetchImpl });

    expect(JSON.parse(calls[0]!.body).generation_config).toEqual({ speech_config: [{ voice: "Kore" }] });
  });

  it("google preset: fails closed for an unsupported model or a response with no audio", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    try {
      await synthesizeSpeech({ ...googleRoute, modelId: "gemini-tts-2.5-flash-preview" }, "Hi", { fetchImpl });
      expect.unreachable("an unsupported model must be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(TtsError);
      expect((error as TtsError).code).toBe("unsupported_provider");
      expect((error as Error).message).not.toContain("goog-tts-secret");
    }
    expect(calls).toHaveLength(0);

    const noAudio = mockFetch({ ok: true, status: 200, bytes: new TextEncoder().encode("{}") });
    await expect(synthesizeSpeech(googleRoute, "Hi", { fetchImpl: noAudio.fetchImpl })).rejects.toMatchObject({
      code: "invalid_audio",
    });
  });

  it("elevenlabs preset: native TTS path with xi-api-key, exact model, NO voice field", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    const { bytes } = await synthesizeSpeech(elevenRoute, "Welcome to the interview.", { fetchImpl });

    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/eleven_v3?output_format=mp3_44100_128",
    );
    expect(calls[0]!.headers["xi-api-key"]).toBe("xi-tts-secret");
    expect(calls[0]!.headers["authorization"]).toBeUndefined();
    const body = JSON.parse(calls[0]!.body);
    expect(body.text).toBe("Welcome to the interview.");
    expect(body.model_id).toBe("eleven_v3");
    // Voice Library voices are unavailable on the free tier, so the
    // adapter must never send a voice id (provider default is correct).
    expect(body.voice).toBeUndefined();
  });

  it("uses the chosen premade voice in the ElevenLabs path but keeps the exact model id in the body", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    await synthesizeSpeech({ ...elevenRoute, voiceId: "21m00Tcm4TlvDq8ikWAM" }, "Hi", { fetchImpl });

    expect(calls[0]!.url).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM?output_format=mp3_44100_128",
    );
    expect(JSON.parse(calls[0]!.body).model_id).toBe("eleven_v3");
    expect(JSON.parse(calls[0]!.body).voice).toBeUndefined();
  });

  it("sends the chosen Fish Audio voice as reference_id while the model header keeps the exact validated model", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    await synthesizeSpeech({ ...fishRoute, voiceId: "official-voice-id" }, "Hi", { fetchImpl });

    // The header selects the BILLED synthesis model — a voice id there would
    // be unrecognised and silently fall back to the paid s2.1-pro. The voice
    // belongs in the JSON body's reference_id instead.
    expect(calls[0]!.headers["model"]).toBe("s3-pro-free");
    expect(JSON.parse(calls[0]!.body)).toEqual({
      text: "Hi",
      format: "mp3",
      reference_id: "official-voice-id",
    });
  });

  it("uses the chosen voice for OpenAI-compatible TTS and rejects a model-invalid voice", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });

    await synthesizeSpeech({ ...openAiRoute, voiceId: "verse" }, "Hi", { fetchImpl });
    expect(JSON.parse(calls[0]!.body).voice).toBe("verse");

    const invalid = { ...openAiRoute, modelId: "tts-1", voiceId: "verse" };
    expect(() => assertTtsWireSupported(invalid)).toThrowError(
      expect.objectContaining({ code: "unsupported_provider" }),
    );
    expect(calls).toHaveLength(1);
  });

  it("a custom row pointing at api.elevenlabs.io uses the native wire by host", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    const route = { ...elevenRoute, providerType: "custom", providerName: "relay" };

    await synthesizeSpeech(route, "Hi", { fetchImpl });

    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/eleven_v3?output_format=mp3_44100_128");
    expect(calls[0]!.headers["xi-api-key"]).toBe("xi-tts-secret");
  });

  it("uses the OpenAI-compatible speech wire for other routes", async () => {
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    const route: ProviderRoute = {
      providerName: "my-gateway",
      providerType: "custom",
      baseUrl: "https://gw.example/v1",
      modelId: "voice-model",
      apiKey: "sk-secret",
    };

    await synthesizeSpeech(route, "Hi", { fetchImpl });

    expect(calls[0]!.url).toBe("https://gw.example/v1/audio/speech");
    expect(JSON.parse(calls[0]!.body)).toMatchObject({ model: "voice-model", input: "Hi" });
    expect(calls[0]!.headers["model"]).toBeUndefined();
  });

  it("refuses unrecognised Fish Audio model ids before any network call (fail closed)", async () => {
    // The native wire always sends the id in the `model` header; an id outside
    // the documented catalogue would fail opaquely at the provider.
    const { fetchImpl, calls } = mockFetch({ ok: true, status: 200 });
    const unknown: TtsRoute = { ...fishRoute, modelId: "made-up-model" };

    await expect(synthesizeSpeech(unknown, "Hi", { fetchImpl })).rejects.toMatchObject({
      name: "TtsError",
      code: "unsupported_provider",
    });
    expect(() => assertTtsWireSupported(unknown)).toThrowError(
      expect.objectContaining({ code: "unsupported_provider" }),
    );
    expect(calls).toHaveLength(0);

    // The documented list is still accepted, including the legacy s1 model
    // (retires 31 Dec 2026). The expired s2.1-pro-free tier is rejected.
    expect(() => assertTtsWireSupported(fishRoute)).not.toThrow();
    expect(() => assertTtsWireSupported({ ...fishRoute, modelId: "s3-pro" })).not.toThrow();
    expect(() => assertTtsWireSupported({ ...fishRoute, modelId: "s3-pro-free" })).not.toThrow();
    expect(() => assertTtsWireSupported({ ...fishRoute, modelId: "s2.1-pro-free" })).toThrowError(
      expect.objectContaining({ code: "unsupported_provider" }),
    );
    expect(() => assertTtsWireSupported({ ...fishRoute, modelId: "s1" })).not.toThrow();
    // Custom OpenAI-compatible ids stay unrestricted.
    expect(() =>
      assertTtsWireSupported({ ...fishRoute, providerType: "custom", providerName: "gw", baseUrl: "https://gw.example/v1", modelId: "voice-x" }),
    ).not.toThrow();
  });

  it("aborts a stalled response body at the synthesis deadline and reports generation_failed", async () => {
    // A provider that returns headers promptly and then stalls mid-audio: the
    // deadline must cover body consumption, not just the initial fetch.
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
      return controller.signal;
    });
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start() {
            // Never enqueue and never close — the body hangs until aborted.
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    try {
      const settled = synthesizeSpeech(fishRoute, "Hi", { fetchImpl }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      const outcome = await settled;

      expect(timeoutSpy).toHaveBeenCalledWith(30_000);
      if (outcome.ok) throw new Error("the stalled body must reject, not resolve");
      expect(outcome.error).toBeInstanceOf(TtsError);
      expect((outcome.error as TtsError).code).toBe("generation_failed");
    } finally {
      vi.useRealTimers();
      timeoutSpy.mockRestore();
    }
  });

  it("reports provider failures as typed errors without leaking the key (all wires)", async () => {
    for (const route of [fishRoute, openAiRoute, elevenRoute, googleRoute]) {
      const fetchImpl = (async () =>
        new Response(`no credit for key ${route.apiKey} at ${route.baseUrl}`, { status: 402 })) as typeof fetch;
      try {
        await synthesizeSpeech(route, "Hi", { fetchImpl });
        expect.unreachable("provider failure must reject");
      } catch (error) {
        expect(error).toBeInstanceOf(TtsError);
        expect((error as TtsError).code).toBe("generation_failed");
        expect((error as Error).message).not.toContain(route.apiKey);
        expect((error as Error).message).not.toContain(route.baseUrl);
      }
    }
  });

  it("reports empty audio as invalid_audio", async () => {
    const { fetchImpl } = mockFetch({ ok: true, status: 200, bytes: new Uint8Array(0) });
    try {
      await synthesizeSpeech(openAiRoute, "Hi", { fetchImpl });
      expect.unreachable("empty audio must reject");
    } catch (error) {
      expect(error).toBeInstanceOf(TtsError);
      expect((error as TtsError).code).toBe("invalid_audio");
    }
  });
});
