import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmError } from "@/lib/ai/llm";
import { TtsError } from "@/lib/ai/tts";
import { AgentError } from "@/lib/interview/agent";
import { GenerationError } from "@/lib/interview/generation";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  startComposedGeneration: vi.fn(),
  assertComposedOwner: vi.fn(),
  completeComposedGeneration: vi.fn(),
  runAgentTurn: vi.fn(),
  resolveForOutboundCall: vi.fn(),
  synthesizeSpeech: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/interview/generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/generation")>();
  return {
    ...actual,
    startComposedGeneration: mocks.startComposedGeneration,
    assertComposedOwner: mocks.assertComposedOwner,
    // The hot routes use the cached ownership check; delegate so a test can
    // stub ownership once through assertComposedOwner.
    requireComposedOwnership: (userId: string, id: string) =>
      mocks.assertComposedOwner(userId, id),
    completeComposedGeneration: mocks.completeComposedGeneration,
  };
});
vi.mock("@/lib/interview/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/agent")>();
  return { ...actual, runAgentTurn: mocks.runAgentTurn };
});
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/ai/tts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/tts")>();
  return { ...actual, synthesizeSpeech: mocks.synthesizeSpeech };
});

import { POST as start } from "./route";
import { POST as complete } from "./[id]/complete/route";
import { POST as tts } from "./[id]/tts/route";
import { POST as turn } from "./[id]/turn/route";

const USER = "33333333-3333-4333-8333-333333333333";
const ctx = { params: Promise.resolve({ id: "g1" }) } as never;
const CONFIG = {
  purpose: "practice",
  jobRole: "Engineer",
  jobDescription: "",
  strictness: "balanced",
  category: "technical",
};

function request(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function turnRequest(body: unknown) {
  return request("http://localhost/api/v1/interviews/composed-generation/g1/turn", body);
}
function ttsRequest(body: unknown) {
  return request("http://localhost/api/v1/interviews/composed-generation/g1/tts", body);
}
function completeRequest(body: unknown) {
  return request("http://localhost/api/v1/interviews/composed-generation/g1/complete", body);
}

describe("composed generation routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });
    mocks.assertComposedOwner.mockResolvedValue({ id: "g1", userId: USER });
    mocks.startComposedGeneration.mockResolvedValue({ id: "g1" });
    mocks.runAgentTurn.mockResolvedValue({
      reply: "Which role?",
      missingFields: ["jobRole"],
      config: null,
      ready: false,
    });
    mocks.resolveForOutboundCall.mockResolvedValue({
      providerName: "openai",
      providerType: "preset",
      baseUrl: "https://api.example.com/v1",
      modelId: "exact-tts-model",
      apiKey: "sk-secret",
      voiceId: "configured-voice",
    });
    mocks.synthesizeSpeech.mockResolvedValue({
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "audio/mpeg",
    });
    mocks.completeComposedGeneration.mockResolvedValue({ invitationPath: "/interview/token" });
  });

  it("starts a generation only for a signed-in candidate", async () => {
    mocks.requireApiAccount.mockResolvedValueOnce(null);
    const denied = await start();
    expect(denied.status).toBe(401);
    expect(mocks.startComposedGeneration).not.toHaveBeenCalled();

    const response = await start();
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "g1" });
    expect(mocks.startComposedGeneration).toHaveBeenCalledWith(USER);
  });

  it("runs one planner turn through the owner's configured LLM", async () => {
    mocks.requireApiAccount.mockResolvedValueOnce(null);
    expect((await turn(turnRequest({ messages: [{ role: "candidate", content: "hi" }] }), ctx)).status).toBe(401);

    mocks.assertComposedOwner.mockRejectedValueOnce(new GenerationError("not_found", "not yours"));
    const foreign = await turn(turnRequest({ messages: [{ role: "candidate", content: "hi" }] }), ctx);
    expect(foreign.status).toBe(404);
    expect(mocks.runAgentTurn).not.toHaveBeenCalled();

    const messages = [{ role: "candidate", content: "I want practice" }];
    const response = await turn(turnRequest({ messages }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      result: { reply: "Which role?", missingFields: ["jobRole"], config: null, ready: false },
    });
    expect(mocks.runAgentTurn).toHaveBeenCalledWith(USER, { messages });
  });

  it("replays a retried turn instead of calling the provider twice", async () => {
    const messages = [{ role: "candidate", content: "I want practice" }];
    const send = () =>
      turn(
        new Request("http://localhost/api/v1/interviews/composed-generation/g1/turn", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-idempotency-key": "turn-replay-1",
          },
          body: JSON.stringify({ messages }),
        }),
        ctx,
      );

    const first = await send();
    const second = await send();

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // A lost response retried with the same key must not bill a second call.
    expect(mocks.runAgentTurn).toHaveBeenCalledTimes(1);
    expect(await second.json()).toEqual(await first.clone().json());
  });

  it("maps provider failures to safe envelopes and malformed turns to 400", async () => {
    mocks.runAgentTurn.mockRejectedValueOnce(
      new LlmError("generation_failed", "provider refused sk-secret at https://secret.host"),
    );
    const failed = await turn(turnRequest({ messages: [{ role: "candidate", content: "hi" }] }), ctx);
    expect(failed.status).toBe(502);
    const failedBody = JSON.stringify(await failed.json());
    expect(failedBody).not.toContain("sk-secret");
    expect(failedBody).not.toContain("secret.host");

    // An empty conversation is the server-initiated opening turn (the
    // interviewer speaks first), so the malformed case is a blank message.
    const invalid = await turn(turnRequest({ messages: [{ role: "agent", content: "   " }] }), ctx);
    expect(invalid.status).toBe(400);
  });

  it("synthesises planner speech and never echoes a provider key", async () => {
    const response = await tts(ttsRequest({ text: "Which role?" }), ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(mocks.synthesizeSpeech).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "exact-tts-model", voiceId: "configured-voice", apiKey: "sk-secret" }),
      "Which role?",
    );
    expect(JSON.stringify({ url: response.url })).not.toContain("sk-secret");
  });

  it("serves the synthesis wire's real MIME type (Gemini WAV is not relabelled MP3)", async () => {
    mocks.synthesizeSpeech.mockResolvedValueOnce({
      bytes: new Uint8Array([4, 5, 6]),
      mimeType: "audio/wav",
    });
    const response = await tts(ttsRequest({ text: "Which role?" }), ctx);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([4, 5, 6]));
  });

  it("checks generation ownership before resolving a TTS provider", async () => {
    mocks.assertComposedOwner.mockRejectedValueOnce(new GenerationError("not_found", "not yours"));

    const response = await tts(ttsRequest({ text: "Which role?" }), ctx);

    expect(response.status).toBe(404);
    expect(mocks.assertComposedOwner).toHaveBeenCalledWith(USER, "g1");
    expect(mocks.resolveForOutboundCall).not.toHaveBeenCalled();
    expect(mocks.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("trims whitespace before applying the TTS text limit", async () => {
    const text = "a".repeat(2000);
    const response = await tts(ttsRequest({ text: `  ${text}  ` }), ctx);

    expect(response.status).toBe(200);
    expect(mocks.resolveForOutboundCall).toHaveBeenCalledWith(USER, "tts");
    expect(mocks.synthesizeSpeech).toHaveBeenCalledWith(expect.any(Object), text);
  });

  it.each([
    ["blank text", { text: "   " }],
    ["text over 2,000 characters", { text: "a".repeat(2001) }],
    ["a client-supplied voice", { text: "Which role?", voiceId: "untrusted-client-override" }],
  ])("rejects %s before resolving a TTS provider", async (_case, body) => {
    const response = await tts(ttsRequest(body), ctx);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(mocks.resolveForOutboundCall).not.toHaveBeenCalled();
    expect(mocks.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it("reports missing TTS config, unsupported wires and provider failures safely", async () => {
    mocks.resolveForOutboundCall.mockRejectedValueOnce(new Error("no tts"));
    const missing = await tts(ttsRequest({ text: "Hello" }), ctx);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "voice_not_configured" } });

    mocks.synthesizeSpeech.mockRejectedValueOnce(
      new TtsError("unsupported_provider", "sk-secret has no wire"),
    );
    const unsupported = await tts(ttsRequest({ text: "Hello" }), ctx);
    expect(unsupported.status).toBe(422);
    expect(JSON.stringify(await unsupported.json())).not.toContain("sk-secret");

    mocks.synthesizeSpeech.mockRejectedValueOnce(
      new TtsError("generation_failed", "failed at https://secret.host"),
    );
    const failed = await tts(ttsRequest({ text: "Hello" }), ctx);
    expect(failed.status).toBe(502);
    expect(JSON.stringify(await failed.json())).not.toContain("secret.host");

    const invalid = await tts(ttsRequest({ text: "" }), ctx);
    expect(invalid.status).toBe(400);
  });

  it("completes the generation with the owner's validated config", async () => {
    const response = await complete(completeRequest({ config: CONFIG, missingFields: [] }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ invitationPath: "/interview/token" });
    expect(mocks.completeComposedGeneration).toHaveBeenCalledWith(USER, "g1", {
      config: CONFIG,
      missingFields: [],
    });

    mocks.completeComposedGeneration.mockRejectedValueOnce(
      new GenerationError("invalid_state", "not ready"),
    );
    const conflict = await complete(completeRequest({ config: CONFIG, missingFields: [] }), ctx);
    expect(conflict.status).toBe(409);

    mocks.completeComposedGeneration.mockRejectedValueOnce(new z.ZodError([]));
    const invalid = await complete(completeRequest({ config: {}, missingFields: [] }), ctx);
    expect(invalid.status).toBe(400);
  });

  it("maps an unavailable category on completion to 409 and malformed JSON to 400", async () => {
    mocks.completeComposedGeneration.mockRejectedValueOnce(
      new AgentError("category_unavailable", "Category is no longer available."),
    );
    const conflict = await complete(completeRequest({ config: CONFIG, missingFields: [] }), ctx);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: "category_unavailable" },
    });

    const malformed = new Request("http://localhost/api/v1/interviews/composed-generation/g1/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect((await complete(malformed, ctx)).status).toBe(400);

    mocks.completeComposedGeneration.mockRejectedValueOnce(new Error("unexpected failure"));
    const failed = await complete(completeRequest({ config: CONFIG, missingFields: [] }), ctx);
    expect(failed.status).toBe(500);
  });

  it("maps malformed JSON on TTS to 400", async () => {
    const malformed = new Request("http://localhost/api/v1/interviews/composed-generation/g1/tts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const response = await tts(malformed, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(mocks.synthesizeSpeech).not.toHaveBeenCalled();
  });
});
