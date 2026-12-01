import { describe, expect, it, vi } from "vitest";
import {
  listProviderVoices,
  openAiVoicesForModel,
  VoiceListError,
  type VoiceListTarget,
} from "./voice-catalog";

/**
 * Hermetic tests for every voice-list wire and its owner-mandated filter.
 * Each fetch is asserted against the documented URL, credential header and
 * response envelope; no real provider is contacted.
 */
function recorder(responses: Array<{ status?: number; body?: unknown; raw?: string }>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    const next = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    const text = next.raw ?? JSON.stringify(next.body ?? {});
    return new Response(text, { status: next.status ?? 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const preset = (overrides: Partial<VoiceListTarget> = {}): VoiceListTarget => ({
  providerType: "preset",
  providerName: "openai",
  modelId: "gpt-4o-mini-tts",
  apiKey: "super-secret-key",
  ...overrides,
});

describe("listProviderVoices — Fish Audio", () => {
  it("uses the curated default-voices wire, maps a bare array and keeps licensed:false defaults", async () => {
    const { fetchImpl, calls } = recorder([
      {
        // Verified live shape: GET /model/default-voices is a BARE ARRAY of
        // official defaults that legitimately carry licensed:false.
        body: [
          {
            _id: "default-1",
            title: "Sarah",
            type: "tts",
            state: "trained",
            licensed: false,
            author: { _id: "d8b0991f96b44e489422ca2ddf0bd31d", nickname: "Fish Official" },
          },
          {
            _id: "default-2",
            title: "Adrian",
            type: "tts",
            state: "trained",
            licensed: false,
          },
          { _id: "not-tts", title: "Other", type: "other", state: "trained" },
          { _id: "not-trained", title: "Draft", type: "tts", state: "draft" },
        ],
      },
    ]);

    const result = await listProviderVoices(preset({ providerName: "fish-audio" }), { fetchImpl });

    expect(result).toEqual({
      voices: [
        { id: "default-1", label: "Sarah" },
        { id: "default-2", label: "Adrian" },
      ],
      source: "provider",
    });
    // One bounded request: no query parameters, no pagination.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.fish.audio/model/default-voices?language=en");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer super-secret-key");
  });

  it("defaults to English and passes explicit Chinese/Malay codes to the wire", async () => {
    for (const language of ["zh", "ms"] as const) {
      const { fetchImpl: defaultFetch, calls: defaultCalls } = recorder([
        { body: [{ _id: "default-en", title: "Sarah", type: "tts", state: "trained" }] },
      ]);
      await listProviderVoices(preset({ providerName: "fish-audio" }), { fetchImpl: defaultFetch });
      expect(defaultCalls[0]!.url).toBe("https://api.fish.audio/model/default-voices?language=en");

      const { fetchImpl, calls } = recorder([
        { body: [{ _id: `default-${language}`, title: language, type: "tts", state: "trained" }] },
      ]);
      const result = await listProviderVoices(preset({ providerName: "fish-audio", language }), {
        fetchImpl,
      });
      expect(result.voices).toEqual([{ id: `default-${language}`, label: language }]);
      expect(calls[0]!.url).toBe(
        `https://api.fish.audio/model/default-voices?language=${language}`,
      );
    }
  });

  it("tolerates a paged {items} envelope from the same wire", async () => {
    const { fetchImpl } = recorder([
      { body: { items: [{ _id: "default-3", title: "Hannah", type: "tts", state: "trained" }] } },
    ]);
    const result = await listProviderVoices(preset({ providerName: "fish-audio" }), { fetchImpl });
    expect(result.voices).toEqual([{ id: "default-3", label: "Hannah" }]);
  });
});

describe("listProviderVoices — ElevenLabs", () => {
  it("keeps only premade voices and follows next_page_token", async () => {
    const { fetchImpl, calls } = recorder([
      {
        body: {
          voices: [
            { voice_id: "v1", name: "Premade One", category: "premade" },
            { voice_id: "v2", name: "Library Two", category: "voice_library" },
          ],
          has_more: true,
          next_page_token: "token 1",
        },
      },
      {
        body: {
          voices: [{ voice_id: "v3", name: "Premade Three", category: "premade" }],
          has_more: false,
          next_page_token: null,
        },
      },
    ]);

    const result = await listProviderVoices(preset({ providerName: "elevenlabs" }), { fetchImpl });

    expect(result.voices).toEqual([
      { id: "v1", label: "Premade One" },
      { id: "v3", label: "Premade Three" },
    ]);
    expect(calls[0]!.url).toBe("https://api.elevenlabs.io/v2/voices?page_size=100");
    expect(calls[0]!.headers["xi-api-key"]).toBe("super-secret-key");
    expect(calls[1]!.url).toBe(
      "https://api.elevenlabs.io/v2/voices?page_size=100&next_page_token=token%201",
    );
  });

  it("bounds pagination to five pages", async () => {
    const { fetchImpl, calls } = recorder([
      {
        body: {
          voices: [{ voice_id: "v1", name: "One", category: "premade" }],
          has_more: true,
          next_page_token: "next",
        },
      },
    ]);

    await listProviderVoices(preset({ providerName: "elevenlabs" }), { fetchImpl });
    expect(calls).toHaveLength(5);
  });
});

describe("listProviderVoices — Google", () => {
  it("uses x-goog-api-key and page_token, mapping id/display_name", async () => {
    const { fetchImpl, calls } = recorder([
      {
        body: {
          voices: [{ id: "Kore", display_name: "Kore", type: "PREBUILT" }],
          next_page_token: "p2",
        },
      },
      {
        body: {
          voices: [{ id: "Zephyr", display_name: "Zephyr", type: "PREBUILT" }],
        },
      },
    ]);

    // A Google voice list is only handed out for an approved Gemini TTS model
    // (shared wire selector); other models fall back to the OpenAI catalogue.
    const result = await listProviderVoices(
      preset({ providerName: "google", modelId: "gemini-3.8-flash-tts" }),
      { fetchImpl },
    );

    expect(result.voices).toEqual([
      { id: "Kore", label: "Kore" },
      { id: "Zephyr", label: "Zephyr" },
    ]);
    expect(result.source).toBe("provider");
    expect(calls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/voices?page_size=100",
    );
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("super-secret-key");
    expect(calls[1]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/voices?page_size=100&page_token=p2",
    );
  });
});

describe("listProviderVoices — Google wire selector (PR #14)", () => {
  it("gives a custom canonical-host row Google voices only for an approved Gemini TTS model", async () => {
    const approved = preset({
      providerType: "custom",
      providerName: "my-google-relay",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.8-flash-tts",
    });
    const { fetchImpl: approvedFetch, calls: approvedCalls } = recorder([
      { body: { voices: [{ id: "Kore", display_name: "Kore" }] } },
    ]);
    const googleVoices = await listProviderVoices(approved, { fetchImpl: approvedFetch });
    expect(googleVoices.source).toBe("provider");
    expect(googleVoices.voices).toEqual([{ id: "Kore", label: "Kore" }]);
    expect(approvedCalls[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/voices?page_size=100",
    );
    expect(approvedCalls[0]!.headers["x-goog-api-key"]).toBe("super-secret-key");

    // The same row with an unapproved model synthesises on the OpenAI-shaped
    // wire, so it must not be handed IDs that wire cannot use.
    const unapproved = { ...approved, modelId: "gemini-tts-2.5-flash-preview" };
    const { fetchImpl: fallbackFetch, calls: fallbackCalls } = recorder([]);
    const fallback = await listProviderVoices(unapproved, { fetchImpl: fallbackFetch });
    expect(fallback.source).toBe("catalogue");
    expect(fallbackCalls).toHaveLength(0);
  });

  it("does not give a custom non-Google host Google voices even when named google", async () => {
    const { fetchImpl, calls } = recorder([]);
    const result = await listProviderVoices(
      preset({
        providerType: "custom",
        providerName: "google",
        baseUrl: "https://gw.example.com/v1",
        modelId: "gemini-3.8-flash-tts",
      }),
      { fetchImpl },
    );
    expect(result.source).toBe("catalogue");
    expect(calls).toHaveLength(0);
  });
});

describe("listProviderVoices — OpenAI catalogue", () => {
  it("filters legacy tts-1 models to the voices they actually support", () => {
    const legacy = openAiVoicesForModel("tts-1").map((voice) => voice.id);
    const hd = openAiVoicesForModel("tts-1-hd").map((voice) => voice.id);
    const modern = openAiVoicesForModel("gpt-4o-mini-tts").map((voice) => voice.id);

    expect(legacy).toEqual(hd);
    expect(legacy).not.toContain("verse");
    expect(legacy).not.toContain("marin");
    expect(modern).toContain("alloy");
    expect(modern).toContain("verse");
    expect(modern).toContain("marin");
    expect(modern).toContain("cedar");
  });

  it("reports the fixed catalogue without any network call", async () => {
    const { fetchImpl, calls } = recorder([]);
    const result = await listProviderVoices(preset({ modelId: "tts-1" }), { fetchImpl });
    expect(result.source).toBe("catalogue");
    expect(result.voices.map((voice) => voice.id)).not.toContain("verse");
    expect(result.note).toContain("no voice list");
    expect(calls).toHaveLength(0);
  });
});

describe("listProviderVoices — failures", () => {
  it("returns fixed errors that never echo the key or a provider body", async () => {
    const fetchImpl = (async () =>
      new Response(`invalid key ${"super-secret-key"} at https://secret.host`, { status: 401 })) as typeof fetch;
    try {
      await listProviderVoices(preset({ providerName: "elevenlabs" }), { fetchImpl });
      expect.unreachable("a failed list must reject");
    } catch (error) {
      expect(error).toBeInstanceOf(VoiceListError);
      const message = (error as Error).message;
      expect(message).not.toContain("super-secret-key");
      expect(message).not.toContain("secret.host");
    }
  });

  it("bounds a stalled voice-list body so the picker leaves loading", async () => {
    vi.useFakeTimers();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
      return controller.signal;
    });
    const fetchImpl = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({ start() { /* never enqueue or close */ } }),
        { status: 200 },
      )) as typeof fetch;

    try {
      const settled = listProviderVoices(preset({ providerName: "elevenlabs" }), { fetchImpl }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const outcome = await settled;
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toBeInstanceOf(VoiceListError);
      expect((outcome.error as Error).message).not.toContain("super-secret-key");
    } finally {
      vi.useRealTimers();
      timeoutSpy.mockRestore();
    }
  });
});
