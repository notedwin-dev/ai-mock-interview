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
const STREAM_URL_G2 = "http://localhost/api/v1/interviews/composed-generation/g2/asr/stream";
const STREAM_URL_G3 = "http://localhost/api/v1/interviews/composed-generation/g3/asr/stream";
const ctx = { params: Promise.resolve({ id: "g1" }) } as never;
const ctxG2 = { params: Promise.resolve({ id: "g2" }) } as never;
const ctxG3 = { params: Promise.resolve({ id: "g3" }) } as never;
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
function deleteRequest(streamId: string, url = STREAM_URL) {
  return new Request(`${url}?streamId=${encodeURIComponent(streamId)}`, { method: "DELETE" });
}

async function startBridge(url = STREAM_URL, routeCtx = ctx) {
  const response = await GET(new Request(url), routeCtx);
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

  it("keeps the bridge alive through the close grace period when the client aborts", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const response = await GET(new Request(STREAM_URL, { signal: controller.signal }), ctx);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const { value } = await reader.read();
      const ready = JSON.parse(decoder.decode(value).replace(/^data: /, "").trim()) as {
        type: string;
      };
      expect(ready.type).toBe("ready");
      const session = mocks.sessions.at(-1)!;

      controller.abort();
      // Mic-off closes EventSource first; tearing down now would lose the last
      // utterance before DELETE can finalise it.
      expect(session.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases the arrival rank when the auth lookup rejects", async () => {
    const { streamId, session } = await startBridge();
    mocks.requireApiAccount.mockRejectedValueOnce(new Error("auth database unavailable"));
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(500);
    // A fresh request must not wait on the rank that the rejected lookup left
    // behind: the rank is abandoned from `finally`, not stranded at entry.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    expect(session.events).toEqual([`audio:${B}`]);
  });

  it("does not let a stalled body-only upload block DELETE for another generation", async () => {
    mocks.assertComposedOwner.mockImplementation(async (_userId: string, id: string) => ({
      id,
      userId: USER,
    }));
    await startBridge(); // generation g1
    const g2 = await startBridge(STREAM_URL_G2, ctxG2); // generation g2

    // A body-only POST has no URL key: its key is unknown until the body parses,
    // which never happens here. It must not hold up g2's finalization.
    void POST(
      {
        url: STREAM_URL,
        json: () => new Promise(() => undefined),
        signal: new AbortController().signal,
      } as unknown as Request,
      ctx,
    );

    const response = await DELETE(deleteRequest(g2.streamId, STREAM_URL_G2), ctxG2);
    expect(response.status).toBe(200);
    expect(g2.session.endAudioStream).toHaveBeenCalledTimes(1);
  });

  it("keeps a slow body-only POST ahead of a later URL-keyed POST on the same stream", async () => {
    // A dedicated generation avoids the intentionally stalled upload left
    // behind by the previous test (same generation scope would legitimately
    // block this POST too).
    mocks.assertComposedOwner.mockImplementation(async (_userId: string, id: string) => ({
      id,
      userId: USER,
    }));
    const { streamId, session } = await startBridge(STREAM_URL_G3, ctxG3);
    let releaseBody!: (value: { streamId: string; audioBase64: string }) => void;
    const slowBody = new Promise<{ streamId: string; audioBase64: string }>((resolve) => {
      releaseBody = resolve;
    });
    const slowRequest = new Request(STREAM_URL_G3, { method: "POST" });
    vi.spyOn(slowRequest, "json").mockImplementation(() => slowBody as never);

    // A enters first without a URL stream id: its rank is unkeyed until the
    // body is parsed (which we hold open here).
    const slowPost = POST(slowRequest, ctxG3);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // B arrives later with the stream id in the URL. It must wait for the
    // earlier, still-unkeyed A in the SAME generation rather than overtaking it.
    const fastPost = POST(
      new Request(`${STREAM_URL_G3}?streamId=${streamId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ streamId, audioBase64: B }),
      }),
      ctxG3,
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(session.events).toEqual([]);

    releaseBody({ streamId, audioBase64: A });
    const [a, b] = await Promise.all([slowPost, fastPost]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(session.events).toEqual([`audio:${A}`, `audio:${B}`]);
  });
});
