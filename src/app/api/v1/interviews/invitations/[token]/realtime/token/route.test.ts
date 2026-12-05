import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderConfigError } from "@/lib/providers/config";
import { RealtimeError, RealtimeTokenError } from "@/lib/interview/realtime-token";

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  resolveForOutboundCall: vi.fn(),
  createRealtimeToken: vi.fn(),
}));
vi.mock("@/lib/interview/room-store", () => ({ createDefaultRoomStore: () => ({ context: mocks.context }) }));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/interview/realtime-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/realtime-token")>();
  return { ...actual, createRealtimeToken: mocks.createRealtimeToken };
});

import { POST } from "./route";

const TOKEN = "t".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;
const resolvedRoute = {
  providerName: "google", providerType: "preset", baseUrl: "https://generativelanguage.googleapis.com",
  modelId: "gemini-3.1-flash-live-preview", apiKey: "secret-key",
};

describe("POST .../realtime/token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.context.mockResolvedValue({
      sessionId: "s1", userId: "owner-1", status: "scheduled",
      jobRole: "Backend Engineer", jobDescription: "Design APIs", evaluationMode: "balanced",
      techStack: [], experienceLevel: null, runtimeMode: "custom",
    });
    mocks.resolveForOutboundCall.mockResolvedValue(resolvedRoute);
    mocks.createRealtimeToken.mockResolvedValue({ token: "auth_secret", url: "wss://live.example" });
  });

  it("mints the session with server-built instructions and ignores the client's body", async () => {
    // The AI SDK client POSTs its own sessionConfig; the server must NOT read
    // it — the instructions come from the interview context only.
    const request = new Request("http://localhost/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionConfig: { instructions: "client should be ignored", outputModalities: ["audio"] } }),
    });
    const response = await POST(request, ctx);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      token: "auth_secret", url: "wss://live.example", modelId: "gemini-3.1-flash-live-preview",
    });
    expect(JSON.stringify(body)).not.toContain("secret-key");

    // The session passed to createRealtimeToken carries server-built
    // instructions (role + JD + question budget), not the client's.
    const sessionArg = mocks.createRealtimeToken.mock.calls[0]![1] as {
      instructions: string;
      sessionConfig: { instructions: string };
    };
    expect(sessionArg.instructions).toContain("Backend Engineer");
    expect(sessionArg.instructions).toContain("Design APIs");
    expect(sessionArg.instructions).toContain("mock interview");
    expect(sessionArg.sessionConfig.instructions).toBe(sessionArg.instructions);
    expect(sessionArg.instructions).not.toContain("client should be ignored");
    expect(mocks.createRealtimeToken).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "gemini-3.1-flash-live-preview", apiKey: "secret-key" }),
      expect.objectContaining({ sessionConfig: expect.objectContaining({ instructions: expect.any(String) }) }),
    );
  });

  it("bakes server instructions for a custom row on Google's canonical host", async () => {
    // The minter selects Google by canonical host, not by a free-form label.
    // The invitation route must use that same identity or the instructions
    // are silently dropped from the minted client secret.
    mocks.resolveForOutboundCall.mockResolvedValueOnce({
      providerName: "my-google-relay",
      providerType: "custom",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      modelId: "gemini-3.1-flash-live-preview",
      apiKey: "secret-key",
    });

    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain("secret-key");

    const call = mocks.createRealtimeToken.mock.calls[0]!;
    expect(call[0]).toMatchObject({
      providerName: "my-google-relay",
      modelId: "gemini-3.1-flash-live-preview",
    });
    const sessionArg = call[1] as
      | { instructions: string; sessionConfig: { instructions: string } }
      | undefined;
    expect(sessionArg).toBeDefined();
    expect(sessionArg!.instructions).toContain("Backend Engineer");
    expect(sessionArg!.instructions).toContain("Design APIs");
    expect(sessionArg!.sessionConfig.instructions).toBe(sessionArg!.instructions);
  });

  it("returns only the ElevenLabs client secret and WS URL for an elevenlabs route", async () => {
    mocks.resolveForOutboundCall.mockResolvedValueOnce({
      providerName: "elevenlabs", providerType: "preset", baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_realtime_v1_mini", apiKey: "sk_elevenlabs_secret_key",
    });
    mocks.createRealtimeToken.mockResolvedValueOnce({
      token: "el_client_secret",
      url: "wss://api.elevenlabs.io/v1/convai/realtime",
      expiresAt: 1_000_000_000,
    });

    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      token: "el_client_secret",
      url: "wss://api.elevenlabs.io/v1/convai/realtime",
      modelId: "eleven_realtime_v1_mini",
    });
    // The stored provider key is write-only: it must never reach the client.
    expect(JSON.stringify(body)).not.toContain("sk_elevenlabs_secret_key");
    expect(mocks.createRealtimeToken).toHaveBeenCalledWith(
      expect.objectContaining({
        providerName: "elevenlabs",
        modelId: "eleven_realtime_v1_mini",
        apiKey: "sk_elevenlabs_secret_key",
      }),
    );
    // No Google-style session payload on the ElevenLabs wire.
    expect(mocks.createRealtimeToken.mock.calls[0]).toHaveLength(1);
  });

  it("refuses invalid links", async () => {
    mocks.context.mockResolvedValueOnce(null);
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(mocks.createRealtimeToken).not.toHaveBeenCalled();
  });

  it("reports a missing realtime configuration as 409", async () => {
    mocks.resolveForOutboundCall.mockRejectedValueOnce(new ProviderConfigError("not_found", "No enabled provider serves realtime."));
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "realtime_not_configured" } });
  });

  it("maps an unsupported realtime provider to a typed 502", async () => {
    // The real minter throws RealtimeTokenError for unsupported providers.
    mocks.createRealtimeToken.mockRejectedValueOnce(
      new RealtimeTokenError("openai", "unsupported_provider", "Realtime sessions are not supported for provider \"openai\"."),
    );
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "realtime_provider_unsupported" } });
    // A generic setup failure keeps the generic envelope (no credential leak).
    mocks.createRealtimeToken.mockRejectedValueOnce(new RealtimeError("setup_failed", "boom secret-key"));
    const failed = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(failed.status).toBe(502);
    const failedBody = await failed.json();
    expect(failedBody).toMatchObject({ error: { code: "realtime_setup_failed" } });
    expect(JSON.stringify(failedBody)).not.toContain("secret-key");
  });
});
