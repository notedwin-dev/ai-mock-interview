import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeCallbacks {
  onReady?: () => void;
  onPartial?: (text: string) => void;
  onTranscript?: (text: string) => void;
  onFinal?: () => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

interface FakeSession {
  events: string[];
  sendAudio: ReturnType<typeof vi.fn>;
  endAudioStream: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  ready: boolean;
  closed: boolean;
}

const mocks = vi.hoisted(() => {
  const sessions: FakeSession[] = [];
  const opened: Array<{ session: FakeSession; callbacks: FakeCallbacks }> = [];
  return {
    requireApiAccount: vi.fn(),
    assertComposedOwner: vi.fn(),
    resolveForOutboundCall: vi.fn(),
    sessions,
    opened,
    makeSession() {
      const events: string[] = [];
      const session = {
        events,
        sendAudio: vi.fn((audio: string) => {
          events.push(`audio:${audio}`);
        }),
        endAudioStream: vi.fn(() => {
          events.push("end");
        }),
        close: vi.fn(() => {
          session.closed = true;
        }),
        ready: true,
        closed: false,
      };
      sessions.push(session);
      return session;
    },
  };
});

vi.mock("@/lib/auth/guard", () => ({ requireApiAccount: mocks.requireApiAccount }));
vi.mock("@/lib/interview/generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/generation")>();
  return { ...actual, assertComposedOwner: mocks.assertComposedOwner };
});
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/ai/live-transcribe", () => ({
  // Same guard as the real helper: only the Google live wire may be dialled.
  isLiveTranscribeRoute: (route: { providerType: string; providerName: string; modelId: string }) =>
    route.providerType === "preset" &&
    route.providerName === "google" &&
    route.modelId.includes("transcribe-live"),
  openLiveTranscription: (_route: unknown, callbacks: FakeCallbacks) => {
    const session = mocks.makeSession();
    mocks.opened.push({ session, callbacks });
    callbacks.onReady?.();
    return session;
  },
}));

import { DELETE, GET, POST } from "./route";

const USER = "33333333-3333-4333-8333-333333333333";
const STREAM_URL = "http://localhost/api/v1/interviews/composed-generation/g1/asr/stream";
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
const A = "AQI=";
const B = "AwQ=";

function postRequest(streamId: string, audioBase64: string) {
  return new Request(`${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ streamId, audioBase64 }),
  });
}
function deleteRequest(streamId: string) {
  return new Request(`${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`, { method: "DELETE" });
}

async function startBridge() {
  const response = await GET(new Request(STREAM_URL), ctx);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const { value } = await reader.read();
  const event = JSON.parse(decoder.decode(value).replace(/^data: /, "").trim()) as {
    type: string;
    streamId: string;
  };
  expect(event.type).toBe("ready");
  return { streamId: event.streamId, session: mocks.sessions.at(-1)!, reader, decoder };
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>, decoder: TextDecoder) {
  const { value } = await reader.read();
  return JSON.parse(decoder.decode(value).replace(/^data: /, "").trim()) as { type: string; text?: string };
}

describe("composed ASR live-stream route", () => {
  beforeEach(() => {
    // Bridges live in module state; signal provider close so each test starts
    // with a fresh stream budget (the route caps concurrent streams).
    for (const { callbacks } of mocks.opened) callbacks.onClose?.();
    vi.clearAllMocks();
    mocks.sessions.length = 0;
    mocks.opened.length = 0;
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });
    mocks.assertComposedOwner.mockResolvedValue({ id: "g1", userId: USER });
    mocks.resolveForOutboundCall.mockResolvedValue(GOOGLE_LIVE);
  });

  it("refuses unauthenticated callers and never hands a non-Google key to the bridge", async () => {
    mocks.requireApiAccount.mockResolvedValueOnce(null);
    const denied = await GET(new Request(STREAM_URL), ctx);
    expect(denied.status).toBe(401);
    expect(mocks.opened).toHaveLength(0);
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });

    mocks.resolveForOutboundCall.mockResolvedValueOnce(OPENAI_BATCH);
    const unsupported = await GET(new Request(STREAM_URL), ctx);
    expect(unsupported.status).toBe(409);
    expect(await unsupported.json()).toMatchObject({ error: { code: "streaming_not_supported" } });
    expect(mocks.opened).toHaveLength(0);
    expect(mocks.resolveForOutboundCall).toHaveBeenCalledWith(USER, "asr");
  });

  it("relays PCM in capture order and publishes partial and final captions", async () => {
    const { streamId, session, reader, decoder } = await startBridge();
    const postedA = await POST(postRequest(streamId, A), ctx);
    expect(postedA.status).toBe(200);
    const postedB = await POST(postRequest(streamId, B), ctx);
    expect(postedB.status).toBe(200);
    expect(session.events).toEqual([`audio:${A}`, `audio:${B}`]);

    mocks.opened.at(-1)!.callbacks.onPartial?.("Hello");
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "Hello" });
    mocks.opened.at(-1)!.callbacks.onTranscript?.("Hello ");
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Hello " });
    mocks.opened.at(-1)!.callbacks.onFinal?.();
    expect(await readEvent(reader, decoder)).toEqual({ type: "final" });
  });

  it("rejects a relay from a different generation", async () => {
    const { streamId, session } = await startBridge();
    const foreign = await POST(postRequest(streamId, A), ctxOther);
    expect(foreign.status).toBe(404);
    expect(session.sendAudio).not.toHaveBeenCalled();
  });

  it("finalizes the last utterance on DELETE", async () => {
    const { streamId, session } = await startBridge();
    const response = await DELETE(deleteRequest(streamId), ctx);
    expect(response.status).toBe(200);
    expect(session.endAudioStream).toHaveBeenCalledTimes(1);
  });
});
