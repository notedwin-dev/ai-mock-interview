import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  validateProviderTarget: vi.fn(),
  listProviderVoices: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, validateProviderTarget: mocks.validateProviderTarget };
});
vi.mock("@/lib/providers/voice-catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/voice-catalog")>();
  return { ...actual, listProviderVoices: mocks.listProviderVoices };
});

import { POST } from "./route";

const USER_ID = "77777777-7777-4777-8777-777777777777";

function request(body: unknown) {
  return new Request("http://localhost/api/v1/providers/discover-voices", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const body = {
  providerType: "custom",
  providerName: "my-gateway",
  baseUrl: " https://gw.example.com/v1 ",
  apiKey: "gw-secret",
  modelId: "tts-1",
};

describe("/api/v1/providers/discover-voices", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER_ID } });
    mocks.validateProviderTarget.mockReturnValue({ normalizedBaseUrl: "https://gw.example.com/v1" });
    mocks.listProviderVoices.mockResolvedValue({
      voices: [{ id: "alloy", label: "alloy" }],
      source: "catalogue",
      note: "fixed catalogue",
    });
  });

  it("requires an authenticated candidate", async () => {
    mocks.requireApiAccount.mockResolvedValue(null);
    expect((await POST(request(body))).status).toBe(401);
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("validates the transient target and filters voices by the chosen model", async () => {
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    expect(mocks.validateProviderTarget).toHaveBeenCalledWith(expect.objectContaining({
      providerType: "custom",
      providerName: "my-gateway",
    }));
    expect(mocks.listProviderVoices).toHaveBeenCalledWith({
      providerType: "custom",
      providerName: "my-gateway",
      baseUrl: "https://gw.example.com/v1",
      modelId: "tts-1",
      apiKey: "gw-secret",
      language: "en",
    });
    const text = await response.text();
    expect(JSON.parse(text).voices).toEqual([{ id: "alloy", label: "alloy" }]);
    expect(text).not.toContain("gw-secret");
  });

  it("passes an explicit Malay language through to the voice list", async () => {
    const response = await POST(request({ ...body, language: "ms" }));
    expect(response.status).toBe(200);
    expect(mocks.listProviderVoices).toHaveBeenCalledWith({
      providerType: "custom",
      providerName: "my-gateway",
      baseUrl: "https://gw.example.com/v1",
      modelId: "tts-1",
      apiKey: "gw-secret",
      language: "ms",
    });
  });

  it("rejects an unsupported language before any outbound call", async () => {
    const response = await POST(request({ ...body, language: "ja" }));
    expect(response.status).toBe(400);
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });

  it("rejects a malformed body before any outbound call", async () => {
    const response = await POST(request({ providerType: "preset" }));
    expect(response.status).toBe(400);
    expect(mocks.listProviderVoices).not.toHaveBeenCalled();
  });
});
