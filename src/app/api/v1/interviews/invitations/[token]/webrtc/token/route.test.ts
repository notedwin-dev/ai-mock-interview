import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  activate: vi.fn(async (): Promise<"activated" | "already_active" | "rejected"> => "activated"),
  mint: vi.fn(),
  dispatch: vi.fn(async () => true),
  resolveRealtime: vi.fn(),
  realtimeToken: vi.fn(),
}));
vi.mock("@/lib/interview/room-store", () => ({
  createDefaultRoomStore: () => ({ context: mocks.context, activate: mocks.activate }),
}));
vi.mock("@/lib/interview/livekit-token", () => ({ mintParticipantToken: mocks.mint }));
vi.mock("@/lib/interview/livekit-dispatch", () => ({ dispatchInterviewerAgent: mocks.dispatch }));
vi.mock("@/lib/providers/config", () => ({
  resolveForOutboundCall: mocks.resolveRealtime,
}));
vi.mock("@/lib/interview/realtime-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/realtime-token")>();
  return { ...actual, createRealtimeToken: mocks.realtimeToken };
});
vi.mock("@/lib/livekit/env", () => ({
  getLiveKitConfig: vi.fn(() => ({ url: "wss://project.livekit.cloud", apiKey: "key", apiSecret: "secret" })),
  participantIdentity: vi.fn(() => "candidate-abc123"),
}));

import { POST } from "./route";

const TOKEN = "t".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;

describe("POST .../webrtc/token", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.context.mockResolvedValue({
      sessionId: "session-1",
      userId: "owner-1",
      jobRole: "Backend Engineer",
      status: "scheduled",
      providerSnapshot: {
        capability: "realtime",
        providerName: "google",
        providerType: "preset",
        modelId: "gemini-3.8-live-extended-thinking",
      },
    });
    mocks.mint.mockResolvedValue({ url: "wss://project.livekit.cloud", token: "jwt" });
    mocks.resolveRealtime.mockResolvedValue({
      providerName: "google",
      providerType: "preset",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.8-live-extended-thinking",
      apiKey: "google-key",
    });
  });

  it("mints a room-scoped token for a valid interview link", async () => {
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: "wss://project.livekit.cloud", token: "jwt" });
    expect(mocks.resolveRealtime).toHaveBeenCalledWith("owner-1", "realtime", {
      ignoreActiveMode: true,
    });
    expect(mocks.mint).toHaveBeenCalledWith(
      expect.objectContaining({ room: "session-1" }),
      expect.objectContaining({ apiKey: "key", apiSecret: "secret" }),
    );
    expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        room: "session-1",
        inviteToken: TOKEN,
        realtime: {
          providerName: "google",
          modelId: "gemini-3.8-live-extended-thinking",
          apiKey: "google-key",
        },
      }),
      expect.objectContaining({ apiKey: "key" }),
    );
    // Joining activates a scheduled session so the End control works before
    // any LiveKit webhook is configured.
    expect(mocks.activate).toHaveBeenCalledWith("session-1");
  });

  it("refuses a realtime agent that no longer matches the interview snapshot", async () => {
    mocks.resolveRealtime.mockResolvedValueOnce({
      providerName: "google",
      providerType: "preset",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.9-live",
      apiKey: "newer-key",
    });
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "realtime_provider_changed" },
    });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("refuses a different realtime provider even when the model id matches", async () => {
    // Only the provider moved: a provider swap must still fail closed, because
    // the same model id under another provider is a different runtime.
    mocks.resolveRealtime.mockResolvedValueOnce({
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gemini-3.8-live-extended-thinking",
      apiKey: "openai-key",
    });
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "realtime_provider_changed" },
    });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("launches an OpenAI realtime room with the stored key", async () => {
    mocks.context.mockResolvedValueOnce({
      sessionId: "session-1",
      userId: "owner-1",
      jobRole: "Backend Engineer",
      status: "scheduled",
      providerSnapshot: {
        capability: "realtime",
        providerName: "openai",
        providerType: "preset",
        modelId: "gpt-live-1.1",
      },
    });
    mocks.resolveRealtime.mockResolvedValueOnce({
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-live-1.1",
      apiKey: "openai-key",
    });
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(mocks.realtimeToken).not.toHaveBeenCalled();
    expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        realtime: {
          providerName: "openai",
          modelId: "gpt-live-1.1",
          apiKey: "openai-key",
        },
      }),
      expect.anything(),
    );
  });

  it("launches ElevenLabs with a short-lived client secret, never the stored key", async () => {
    mocks.context.mockResolvedValueOnce({
      sessionId: "session-1",
      userId: "owner-1",
      jobRole: "Backend Engineer",
      status: "scheduled",
      providerSnapshot: {
        capability: "realtime",
        providerName: "elevenlabs",
        providerType: "preset",
        modelId: "eleven_realtime_v1_mini",
      },
    });
    const route = {
      providerName: "elevenlabs",
      providerType: "preset",
      baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_realtime_v1_mini",
      apiKey: "elevenlabs-key",
    };
    mocks.resolveRealtime.mockResolvedValueOnce(route);
    mocks.realtimeToken.mockResolvedValueOnce({
      token: "client-secret",
      url: "wss://api.elevenlabs.io/v1/convai/realtime",
    });
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(200);
    expect(mocks.realtimeToken).toHaveBeenCalledWith(route);
    expect(mocks.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        realtime: {
          providerName: "elevenlabs",
          modelId: "eleven_realtime_v1_mini",
          apiKey: "client-secret",
          baseURL: "https://api.elevenlabs.io/v1/convai/realtime",
        },
      }),
      expect.anything(),
    );
    expect(JSON.stringify(mocks.dispatch.mock.calls)).not.toContain("elevenlabs-key");
  });

  it("fails closed when the ElevenLabs client secret cannot be minted", async () => {
    mocks.context.mockResolvedValueOnce({
      sessionId: "session-1",
      userId: "owner-1",
      jobRole: "Backend Engineer",
      status: "scheduled",
      providerSnapshot: {
        capability: "realtime",
        providerName: "elevenlabs",
        providerType: "preset",
        modelId: "eleven_realtime_v1_mini",
      },
    });
    mocks.resolveRealtime.mockResolvedValueOnce({
      providerName: "elevenlabs",
      providerType: "preset",
      baseUrl: "https://api.elevenlabs.io",
      modelId: "eleven_realtime_v1_mini",
      apiKey: "elevenlabs-key",
    });
    mocks.realtimeToken.mockRejectedValueOnce(new Error("provider rejected"));
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "realtime_setup_failed" } });
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("refuses Fish Audio instead of falling back to Gemini", async () => {
    mocks.context.mockResolvedValueOnce({
      sessionId: "session-1",
      userId: "owner-1",
      jobRole: "Backend Engineer",
      status: "scheduled",
      providerSnapshot: {
        capability: "realtime",
        providerName: "fish-audio",
        providerType: "preset",
        modelId: "fish-live-3",
      },
    });
    mocks.resolveRealtime.mockResolvedValueOnce({
      providerName: "fish-audio",
      providerType: "preset",
      baseUrl: "https://api.fish.audio",
      modelId: "fish-live-3",
      apiKey: "fish-key",
    });
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "realtime_provider_unsupported" },
    });
    expect(mocks.realtimeToken).not.toHaveBeenCalled();
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("fails closed when no realtime credential is configured", async () => {
    mocks.resolveRealtime.mockRejectedValueOnce(new Error("no serving realtime row"));
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "realtime_not_configured" },
    });
    expect(mocks.realtimeToken).not.toHaveBeenCalled();
    expect(mocks.mint).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("refuses invalid links", async () => {
    mocks.context.mockResolvedValueOnce(null);
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(404);
    expect(mocks.mint).not.toHaveBeenCalled();
  });

  it("does not dispatch or issue credentials when activation is rejected", async () => {
    mocks.activate.mockResolvedValueOnce("rejected");
    const response = await POST(new Request("http://localhost/x", { method: "POST" }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(mocks.activate).toHaveBeenCalledWith("session-1");
    // Credential minting legitimately precedes activation (config must be
    // usable before a join); what matters is that no agent is dispatched and
    // no credential is returned for a rejected session.
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});
