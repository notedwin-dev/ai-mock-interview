import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  findOwnedConfigRow: vi.fn(),
  resolveForOutboundCall: vi.fn(),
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
vi.mock("@/lib/providers/voice-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/voice-catalog")>();
  return { ...actual, listProviderVoices: mocks.listProviderVoices };
});

import { GET } from "./route";
import { VoiceListError } from "@/lib/providers/voice-catalog";

const USER_ID = "55555555-5555-4555-8555-555555555555";
const CONFIG_ID = "66666666-6666-4666-8666-666666666666";
const context = { params: Promise.resolve({ providerName: "elevenlabs" }) } as never;
const route = {
  providerName: "elevenlabs",
  providerType: "preset",
  baseUrl: "https://api.elevenlabs.io",
  modelId: "eleven_v3",
  apiKey: "xi-secret",
};

function request(query = `?configId=${CONFIG_ID}`) {
  return new Request(`http://localhost/api/v1/providers/configurations/elevenlabs/voices${query}`);
}

describe("/api/v1/providers/configurations/[providerName]/voices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
    mocks.findOwnedConfigRow.mockResolvedValue({ userProviderConfigurationId: CONFIG_ID });
    mocks.resolveForOutboundCall.mockResolvedValue(route);
    mocks.listProviderVoices.mockResolvedValue({
      voices: [{ id: "v1", label: "Premade One" }],
      source: "provider",
    });
  });

  it("requires an authenticated candidate before touching the row", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);
    const response = await GET(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.findOwnedConfigRow).not.toHaveBeenCalled();
    expect(mocks.resolveForOutboundCall).not.toHaveBeenCalled();
  });

  it("pins ownership to the caller and the requested configuration id", async () => {
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(mocks.findOwnedConfigRow).toHaveBeenCalledWith(USER_ID, "elevenlabs", CONFIG_ID);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      voices: [{ id: "v1", label: "Premade One" }],
      source: "provider",
    });
    expect(mocks.listProviderVoices).toHaveBeenCalledWith({
      providerType: "preset",
      providerName: "elevenlabs",
      baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_v3",
      apiKey: "xi-secret",
      language: "en",
    });
    // The key travels only to the outbound adapter, never to the browser.
    expect(text).not.toContain("xi-secret");
  });

  it("accepts only en/zh/ms as a voice language", async () => {
    const ok = await GET(request(`?configId=${CONFIG_ID}&language=ms`), context);
    expect(ok.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith(expect.objectContaining({ language: "ms" }));

    const rejected = await GET(request(`?configId=${CONFIG_ID}&language=ja`), context);
    expect(rejected.status).toBe(400);
    expect(mocks.listProviderVoices).toHaveBeenCalledTimes(1);
  });

  it("reports a foreign row as missing and never resolves a credential", async () => {
    mocks.findOwnedConfigRow.mockResolvedValue(null);
    const response = await GET(request(), context);
    expect(response.status).toBe(404);
    expect(mocks.resolveForOutboundCall).not.toHaveBeenCalled();
  });

  it("does not list a different active provider's voices", async () => {
    mocks.resolveForOutboundCall.mockResolvedValue({ ...route, providerName: "openai" });
    const response = await GET(request(), context);
    expect(response.status).toBe(400);
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("lets the editor preview voices for an unsaved model", async () => {
    const response = await GET(request(`?configId=${CONFIG_ID}&modelId=tts-1`), context);
    expect(response.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "tts-1" }),
    );
  });

  it("maps voice-list failures to the safe error envelope", async () => {
    mocks.listProviderVoices.mockRejectedValue(new VoiceListError());
    const response = await GET(request(), context);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: { code: "voice_list_failed" },
    });
  });
});
