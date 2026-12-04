import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  findOwnedConfigRow: vi.fn(),
  resolveForOutboundCall: vi.fn(),
  decryptApiKey: vi.fn(),
  listProviderVoices: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return {
    ...actual,
    findOwnedConfigRow: mocks.findOwnedConfigRow,
    resolveForOutboundCall: mocks.resolveForOutboundCall,
  };
});
vi.mock("@/lib/providers/encryption", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/encryption")>();
  return { ...actual, decryptApiKey: mocks.decryptApiKey };
});
vi.mock("@/lib/providers/voice-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/voice-catalog")>();
  return { ...actual, listProviderVoices: mocks.listProviderVoices };
});

import { GET } from "./route";
import { ProviderConfigError } from "@/lib/providers/config";
import { VoiceListError } from "@/lib/providers/voice-catalog";

const USER_ID = "55555555-5555-4555-8555-555555555555";
const CONFIG_ID = "66666666-6666-4666-8666-666666666666";

function context(providerName = "elevenlabs") {
  return { params: Promise.resolve({ providerName }) } as never;
}

function request(query = `?configId=${CONFIG_ID}`, providerName = "elevenlabs") {
  return new Request(
    `http://localhost/api/v1/providers/configurations/${providerName}/voices${query}`,
  );
}

function storedRow(overrides: Record<string, unknown> = {}) {
  return {
    userProviderConfigurationId: CONFIG_ID,
    providerType: "preset",
    providerName: "elevenlabs",
    baseUrl: null,
    capabilitiesJson: { tts: { modelId: "eleven_v3" } },
    credentialStatus: "valid",
    isEnabled: true,
    encryptedApiKey: new Uint8Array([1, 2, 3]),
    encryptionKeyVersion: "1",
    ...overrides,
  };
}

function activeRoute(overrides: Record<string, unknown> = {}) {
  return {
    providerType: "preset",
    providerName: "elevenlabs",
    baseUrl: "https://api.elevenlabs.io",
    modelId: "eleven_v3",
    apiKey: "active-secret",
    ...overrides,
  };
}

describe("/api/v1/providers/configurations/[providerName]/voices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
    mocks.findOwnedConfigRow.mockResolvedValue(storedRow());
    mocks.decryptApiKey.mockReturnValue("xi-secret");
    mocks.listProviderVoices.mockResolvedValue({
      voices: [{ id: "v1", label: "Premade One" }],
      source: "provider",
    });
  });

  it("requires an authenticated candidate before touching the row", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);
    const response = await GET(request(), context());
    expect(response.status).toBe(401);
    expect(mocks.findOwnedConfigRow).not.toHaveBeenCalled();
    expect(mocks.decryptApiKey).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("uses the owned row's own provider, key and TTS settings", async () => {
    const response = await GET(request(), context());
    expect(response.status).toBe(200);
    expect(mocks.findOwnedConfigRow).toHaveBeenCalledWith(USER_ID, "elevenlabs", CONFIG_ID);
    // An explicit configId pins the row; outbound resolution must not override it.
    expect(mocks.resolveForOutboundCall).not.toHaveBeenCalled();
    expect(mocks.decryptApiKey).toHaveBeenCalledTimes(1);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith({
      providerType: "preset",
      providerName: "elevenlabs",
      baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_v3",
      apiKey: "xi-secret",
      language: "en",
    });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      voices: [{ id: "v1", label: "Premade One" }],
      source: "provider",
    });
    // The key travels only to the outbound adapter, never to the browser.
    expect(text).not.toContain("xi-secret");
  });

  it("lists an owned Fish row even when it is disabled and unvalidated", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(
      storedRow({
        providerName: "fish-audio",
        capabilitiesJson: { tts: { modelId: "s3-pro-free" } },
        credentialStatus: "unvalidated",
        isEnabled: false,
      }),
    );
    mocks.listProviderVoices.mockResolvedValue({
      voices: [{ id: "fish-voice", label: "Fish Voice" }],
      source: "provider",
    });

    const response = await GET(request(`?configId=${CONFIG_ID}`, "fish-audio"), context("fish-audio"));

    expect(response.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith(
      expect.objectContaining({
        providerName: "fish-audio",
        baseUrl: "https://api.fish.audio",
        modelId: "s3-pro-free",
      }),
    );
  });

  it("uses the enabled outbound TTS route when configId is omitted", async () => {
    mocks.resolveForOutboundCall.mockResolvedValue(activeRoute());

    const response = await GET(request(""), context());

    expect(response.status).toBe(200);
    expect(mocks.resolveForOutboundCall).toHaveBeenCalledWith(USER_ID, "tts");
    // An omitted configId must never fall back to the unordered owned-row lookup.
    expect(mocks.findOwnedConfigRow).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).toHaveBeenCalledWith({
      providerType: "preset",
      providerName: "elevenlabs",
      baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_v3",
      apiKey: "active-secret",
      language: "en",
    });
    const text = await response.text();
    expect(text).not.toContain("active-secret");
  });

  it("keeps an omitted configId scoped to the requested provider name", async () => {
    // The active TTS route is another provider: this path has no valid row.
    mocks.resolveForOutboundCall.mockResolvedValue(
      activeRoute({ providerName: "fish-audio", baseUrl: "https://api.fish.audio" }),
    );

    const response = await GET(request(""), context("elevenlabs"));

    expect(response.status).toBe(404);
    expect(mocks.findOwnedConfigRow).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("reports not_found for an omitted configId when no TTS route is enabled", async () => {
    mocks.resolveForOutboundCall.mockRejectedValue(
      new ProviderConfigError(
        "not_found",
        "No enabled provider configuration serves the tts capability.",
      ),
    );

    const response = await GET(request(""), context());

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
    expect(mocks.findOwnedConfigRow).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("still applies the SSRF check when configId is omitted", async () => {
    mocks.resolveForOutboundCall.mockResolvedValue(
      activeRoute({
        providerType: "custom",
        providerName: "local",
        baseUrl: "http://127.0.0.1:8080",
      }),
    );

    const response = await GET(request(""), context("local"));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_base_url" } });
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("accepts only en/zh/ms as a voice language", async () => {
    const ok = await GET(request(`?configId=${CONFIG_ID}&language=ms`), context());
    expect(ok.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith(
      expect.objectContaining({ language: "ms" }),
    );

    const rejected = await GET(request(`?configId=${CONFIG_ID}&language=ja`), context());
    expect(rejected.status).toBe(400);
    expect(mocks.listProviderVoices).toHaveBeenCalledTimes(1);
  });

  it("reports a foreign row as missing and never resolves a credential", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(null);
    const response = await GET(request(), context());
    expect(response.status).toBe(404);
    expect(mocks.decryptApiKey).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("rejects a row that does not serve TTS", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(
      storedRow({ capabilitiesJson: { llm: { modelId: "gpt-6-astra" } } }),
    );
    const response = await GET(request(), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "capability_not_supported" },
    });
    expect(mocks.decryptApiKey).not.toHaveBeenCalled();
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("rejects a stored custom row whose Base URL is not safe", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(
      storedRow({
        providerType: "custom",
        providerName: "local",
        baseUrl: "http://127.0.0.1:8080",
      }),
    );
    const response = await GET(request(`?configId=${CONFIG_ID}`, "local"), context("local"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_base_url" } });
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("rejects a row without a stored credential", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(
      storedRow({ encryptedApiKey: null, encryptionKeyVersion: null }),
    );
    const response = await GET(request(), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "missing_credential" } });
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("lets the editor preview voices for an unsaved model", async () => {
    const response = await GET(request(`?configId=${CONFIG_ID}&modelId=tts-1`), context());
    expect(response.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "tts-1" }),
    );
  });

  it("rejects a blank or overlong model override", async () => {
    const blank = await GET(request(`?configId=${CONFIG_ID}&modelId=`), context());
    expect(blank.status).toBe(400);
    const overlong = await GET(
      request(`?configId=${CONFIG_ID}&modelId=${"x".repeat(201)}`),
      context(),
    );
    expect(overlong.status).toBe(400);
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("maps voice-list failures to the safe error envelope", async () => {
    mocks.listProviderVoices.mockRejectedValue(new VoiceListError());
    const response = await GET(request(), context());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "voice_list_failed" },
    });
  });
});
