import { beforeEach, describe, expect, it, vi } from "vitest";
import { AsrError } from "@/lib/ai/asr";
import { GenerationError } from "@/lib/interview/generation";
import { ProviderConfigError } from "@/lib/providers/config";

const mocks = vi.hoisted(() => ({
  requireApiAccount: vi.fn(),
  assertComposedOwner: vi.fn(),
  resolveForOutboundCall: vi.fn(),
  transcribeAudio: vi.fn(),
}));

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/interview/generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/generation")>();
  return { ...actual, assertComposedOwner: mocks.assertComposedOwner };
});
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/ai/asr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/asr")>();
  return { ...actual, transcribeAudio: mocks.transcribeAudio };
});

import { POST as batch } from "./batch/route";
import { GET as config } from "./config/route";

const USER = "33333333-3333-4333-8333-333333333333";
const ctx = { params: Promise.resolve({ id: "g1" }) } as never;
const ctxOther = { params: Promise.resolve({ id: "other" }) } as never;
const GOOGLE_LIVE = {
  providerName: "google",
  providerType: "preset",
  baseUrl: "https://generativelanguage.googleapis.com",
  modelId: "gemini-3.5-transcribe-live",
  apiKey: "sk-secret",
};
const OPENAI_BATCH = {
  providerName: "openai",
  providerType: "preset",
  baseUrl: "https://api.openai.com/v1",
  modelId: "gpt-transcribe",
  apiKey: "sk-secret",
};

function batchRequest(body: unknown) {
  return new Request("http://localhost/api/v1/interviews/composed-generation/g1/asr/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("composed ASR config and batch routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });
    mocks.assertComposedOwner.mockResolvedValue({ id: "g1", userId: USER });
    mocks.resolveForOutboundCall.mockResolvedValue(OPENAI_BATCH);
    mocks.transcribeAudio.mockResolvedValue("I fixed a slow query.");
  });

  it("selects stream only for the Google live-transcription wire", async () => {
    mocks.resolveForOutboundCall.mockResolvedValueOnce(GOOGLE_LIVE);
    const stream = await config(new Request("http://localhost/config"), ctx);
    expect(stream.status).toBe(200);
    expect(await stream.json()).toEqual({ mode: "stream", providerName: "google" });

    const batchMode = await config(new Request("http://localhost/config"), ctx);
    expect(await batchMode.json()).toEqual({ mode: "batch", providerName: "openai" });
  });

  it("keeps the ASR decision owner-scoped and reports missing providers", async () => {
    mocks.requireApiAccount.mockResolvedValueOnce(null);
    expect((await config(new Request("http://localhost/config"), ctx)).status).toBe(401);
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });

    mocks.assertComposedOwner.mockRejectedValueOnce(new GenerationError("not_found", "no"));
    expect((await config(new Request("http://localhost/config"), ctxOther)).status).toBe(404);

    mocks.resolveForOutboundCall.mockRejectedValueOnce(
      new ProviderConfigError("not_found", "no asr"),
    );
    const missing = await config(new Request("http://localhost/config"), ctx);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: { code: "voice_not_configured" } });
  });

  it("transcribes a batch recording through the configured provider", async () => {
    const response = await batch(batchRequest({ audioBase64: "AQID", mimeType: "audio/webm" }), ctx);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "I fixed a slow query." });
    expect(mocks.transcribeAudio).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "gpt-transcribe", apiKey: "sk-secret" }),
      new Uint8Array([1, 2, 3]),
      "audio/webm",
    );
  });

  it("validates the recording and refuses another candidate's generation", async () => {
    expect((await batch(batchRequest({ audioBase64: "", mimeType: "audio/webm" }), ctx)).status).toBe(400);
    mocks.assertComposedOwner.mockRejectedValueOnce(new GenerationError("not_found", "no"));
    expect(
      (await batch(batchRequest({ audioBase64: "AQID", mimeType: "audio/webm" }), ctxOther)).status,
    ).toBe(404);
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it("maps malformed JSON to 400 instead of a 500", async () => {
    const malformed = new Request(
      "http://localhost/api/v1/interviews/composed-generation/g1/asr/batch",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      },
    );
    const response = await batch(malformed, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it("maps ASR failures to stable envelopes without leaking provider text", async () => {
    mocks.transcribeAudio.mockRejectedValueOnce(
      new AsrError("unsupported", "sk-secret has no wire"),
    );
    const unsupported = await batch(batchRequest({ audioBase64: "AQID", mimeType: "audio/webm" }), ctx);
    expect(unsupported.status).toBe(422);
    const body = await unsupported.json();
    expect(body.error).toMatchObject({ code: "voice_unsupported" });
    expect(body.error.message).toContain("Type your answer instead");
    expect(JSON.stringify(body)).not.toContain("sk-secret");

    mocks.transcribeAudio.mockRejectedValueOnce(new AsrError("empty_transcript", "no speech"));
    const empty = await batch(batchRequest({ audioBase64: "AQID", mimeType: "audio/webm" }), ctx);
    expect(empty.status).toBe(422);
    expect(await empty.json()).toMatchObject({ error: { code: "no_speech" } });

    mocks.transcribeAudio.mockRejectedValueOnce(
      new AsrError("generation_failed", "failed at https://secret.host"),
    );
    const failed = await batch(batchRequest({ audioBase64: "AQID", mimeType: "audio/webm" }), ctx);
    expect(failed.status).toBe(502);
    expect(JSON.stringify(await failed.json())).not.toContain("secret.host");
  });
});
