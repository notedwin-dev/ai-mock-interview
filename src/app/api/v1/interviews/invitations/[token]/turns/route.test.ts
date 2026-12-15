import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlmError } from "@/lib/ai/llm";
import { RoomError } from "@/lib/interview/room";
import { ProviderConfigError } from "@/lib/providers/config";

const mocks = vi.hoisted(() => ({
  runRoomTurn: vi.fn(),
  resolveInvitation: vi.fn(),
  resolveForOutboundCall: vi.fn(),
}));
vi.mock("@/lib/interview/room", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/room")>();
  return { ...actual, runRoomTurn: mocks.runRoomTurn };
});
vi.mock("@/lib/interview/invitations", () => ({ resolveInvitation: mocks.resolveInvitation }));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});

import { GET, POST } from "./route";

const TOKEN = "t".repeat(43);
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;
function request(body: unknown) {
  return new Request("http://localhost/api/v1/interviews/invitations/tok/turns", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

describe("token-scoped room turns API", () => {
  beforeEach(() => vi.clearAllMocks());

  it("POST runs one turn through the room engine", async () => {
    const result = { messages: [], endCall: false, created: true };
    mocks.runRoomTurn.mockResolvedValue(result);
    const response = await POST(request({ contentText: "my answer", idempotencyKey: "turn-1" }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(mocks.runRoomTurn).toHaveBeenCalledWith(
      TOKEN,
      { contentText: "my answer", idempotencyKey: "turn-1" },
      expect.objectContaining({
        tts: expect.objectContaining({ synthesize: expect.any(Function), resolveRoute: expect.any(Function) }),
      }),
    );
  });

  it("forwards an explicit no-unit binding unchanged", async () => {
    const result = { messages: [], endCall: false, created: true };
    mocks.runRoomTurn.mockResolvedValue(result);
    const body = {
      contentText: "my answer",
      idempotencyKey: "turn-1",
      expectedUnitId: null,
    };
    const response = await POST(request(body), ctx);
    expect(response.status).toBe(200);
    expect(mocks.runRoomTurn).toHaveBeenCalledWith(
      TOKEN,
      body,
      expect.objectContaining({ deferTts: true }),
    );
  });

  it("resolves typed-turn TTS mode-agnostically for a realtime session", async () => {
    mocks.runRoomTurn.mockResolvedValue({
      messages: [],
      endCall: false,
      created: true,
      audioBase64: null,
      audioMimeType: null,
      deferredInterviewerSequenceNumber: null,
    });
    mocks.resolveForOutboundCall.mockResolvedValue({
      providerName: "fish-audio",
      providerType: "preset",
      baseUrl: "https://api.fish.audio",
      modelId: "s3-pro-free",
      apiKey: "key",
    });

    await POST(request({ contentText: "my answer" }), ctx);

    const deps = mocks.runRoomTurn.mock.calls[0]![2] as {
      tts: { resolveRoute: (userId: string) => Promise<unknown> };
    };
    await deps.tts.resolveRoute("11111111-1111-4111-8111-111111111111");

    // A typed turn's speech is a composed capability: the session's realtime
    // mode must not scope the lookup to a row that carries no tts capability,
    // and composed speech must never come from an unvalidated credential.
    expect(mocks.resolveForOutboundCall).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
      "tts",
      { ignoreActiveMode: true, requireValidated: true },
    );
  });

  it("GET refuses an invalid or revoked link", async () => {
    mocks.resolveInvitation.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/x"), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "invitation_not_found" } });
  });

  it("maps room, provider and validation failures to safe envelopes", async () => {
    mocks.runRoomTurn.mockRejectedValueOnce(new RoomError("invitation_not_found", "This interview link is not available."));
    const missing = await POST(request({ contentText: "hi" }), ctx);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "invitation_not_found" } });

    mocks.runRoomTurn.mockRejectedValueOnce(new RoomError("invalid_state", "This interview is not accepting turns."));
    const invalid = await POST(request({ contentText: "hi" }), ctx);
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_state" } });

    // A stale answer is also a 409 but keeps its own code: the composed
    // transport needs the distinction to release the owed voice answer.
    mocks.runRoomTurn.mockRejectedValueOnce(
      new RoomError(
        "stale_answer",
        "That answer no longer belongs to the current question and was not saved.",
      ),
    );
    const stale = await POST(request({ contentText: "hi" }), ctx);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: {
        code: "stale_answer",
        message: "That answer no longer belongs to the current question and was not saved.",
      },
    });

    mocks.runRoomTurn.mockRejectedValueOnce(
      new LlmError("generation_failed", "provider refused sk-secret"),
    );
    const provider = await POST(request({ contentText: "hi" }), ctx);
    expect(provider.status).toBe(502);
    expect(JSON.stringify(await provider.json())).not.toContain("sk-secret");
  });

  it("returns the provider-setup envelope when the composed LLM is missing", async () => {
    // A realtime session whose account has no validated composed LLM row fails
    // before any credential is used; the candidate needs a setup action, not a
    // generic 500.
    mocks.runRoomTurn.mockRejectedValueOnce(
      new ProviderConfigError(
        "not_found",
        "No validated large-language-model configuration is available.",
      ),
    );
    const response = await POST(request({ contentText: "hi" }), ctx);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("returns a clear setup envelope when custom-mode voice is unavailable", async () => {
    mocks.runRoomTurn.mockRejectedValueOnce(
      new RoomError(
        "tts_unavailable",
        "Speech output is not configured for this interview. Set up a validated voice-output provider in AI configuration before answering.",
      ),
    );
    const response = await POST(request({ contentText: "hi" }), ctx);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: "tts_unavailable",
        message: expect.stringContaining("Speech output is not configured"),
      },
    });
  });
});
