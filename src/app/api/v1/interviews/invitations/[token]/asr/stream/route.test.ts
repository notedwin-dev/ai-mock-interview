import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeCallbacks {
  onReady?: () => void;
  onTranscript?: (text: string) => void;
  onFinal?: () => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

const mocks = vi.hoisted(() => {
  const sessions: Array<{
    events: string[];
    sendAudio: ReturnType<typeof vi.fn>;
    endAudioStream: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    ready: boolean;
    closed: boolean;
  }> = [];
  return {
    context: vi.fn(),
    resolveForOutboundCall: vi.fn(),
    sessions,
    lastCallbacks: undefined as FakeCallbacks | undefined,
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

vi.mock("@/lib/interview/room-store", () => ({
  createDefaultRoomStore: () => ({ context: mocks.context }),
}));
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/ai/live-transcribe", () => ({
  isLiveTranscribeRoute: () => true,
  openLiveTranscription: (_route: unknown, callbacks: FakeCallbacks) => {
    mocks.lastCallbacks = callbacks;
    const session = mocks.makeSession();
    callbacks.onReady?.();
    return session;
  },
}));

import { DELETE, GET, POST } from "./route";

const TOKEN = "t".repeat(43);
const STREAM_URL = "http://localhost/api/v1/interviews/invitations/tok/asr/stream";
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;
const interview = { sessionId: "s1", userId: "owner-1", status: "active" };
// Distinct 4-char, even-byte-count PCM windows.
const A = "AQI=";
const B = "AwQ=";

function getRequest() {
  return new Request(STREAM_URL);
}
function postRequest(streamId: string, audioBase64: string) {
  return new Request(STREAM_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ streamId, audioBase64 }),
  });
}
function deleteRequest(streamId: string) {
  return new Request(`${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`, { method: "DELETE" });
}
function delay<T>(value: T, ms: number) {
  return new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
}

async function startBridge() {
  const response = await GET(getRequest(), ctx);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const { value } = await reader.read();
  const event = decoder.decode(value);
  expect(event).toContain('"type":"ready"');
  const streamId = JSON.parse(event.replace(/^data: /, "").trim()).streamId as string;
  return { streamId, session: mocks.sessions.at(-1)!, reader, decoder };
}

describe("ASR live-stream route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.length = 0;
    mocks.lastCallbacks = undefined;
    mocks.context.mockResolvedValue(interview);
    mocks.resolveForOutboundCall.mockResolvedValue({
      providerName: "google",
      providerType: "preset",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.5-transcribe-live",
      apiKey: "k",
    });
  });

  afterEach(() => {
    // Provider close drives the shared teardown path, clearing timers and
    // abort listeners left by GET/DELETE so tests stay hermetic.
    mocks.lastCallbacks?.onClose?.();
  });

  it("keeps arrival order when an earlier POST has a slow lookup and body read", async () => {
    const { streamId, session } = await startBridge();
    const order: string[] = [];
    session.sendAudio.mockImplementation((audio: string) => {
      session.events.push(audio);
      order.push(audio);
    });

    // The first window arrives first but its lookup and body read are slow.
    mocks.context.mockImplementationOnce(() => delay(interview, 40));
    const first = postRequest(streamId, A);
    vi.spyOn(first, "json").mockImplementation(() => delay({ streamId, audioBase64: A }, 30) as never);

    const slow = POST(first, ctx);
    const fast = POST(postRequest(streamId, B), ctx);

    const slowResponse = await slow;
    const fastResponse = await fast;
    expect(slowResponse.status).toBe(200);
    expect(fastResponse.status).toBe(200);
    expect(order).toEqual([A, B]);
  });

  it("does not let a stalled stream block an unrelated stream", async () => {
    const { streamId: aId, session: aSession } = await startBridge();
    const { streamId: bId, session: bSession } = await startBridge();
    const order: string[] = [];
    aSession.sendAudio.mockImplementation((audio: string) => {
      order.push(`A:${audio}`);
    });
    bSession.sendAudio.mockImplementation((audio: string) => {
      order.push(`B:${audio}`);
    });

    // Hold stream A at its body read while stream B is dispatched. A must not
    // hold a process-wide slot: B's audio is delivered before A resumes.
    let releaseA!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    const stalledA = postRequest(aId, A);
    vi.spyOn(stalledA, "json").mockImplementation((async () => {
      await gate;
      return { streamId: aId, audioBase64: A };
    }) as never);

    const slow = POST(stalledA, ctx);
    const fast = POST(postRequest(bId, B), ctx);

    expect((await fast).status).toBe(200);
    expect(order).toEqual(["B:AwQ="]);

    releaseA();
    expect((await slow).status).toBe(200);
    expect(order).toEqual(["B:AwQ=", "A:AQI="]);
  });

  it("guards a failed lookup and still admits the next window", async () => {
    const { streamId, session } = await startBridge();
    mocks.context.mockRejectedValueOnce(new Error("lookup failed"));

    const failed = await POST(postRequest(streamId, A), ctx);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(session.sendAudio).not.toHaveBeenCalled();

    const ok = await POST(postRequest(streamId, B), ctx);
    expect(ok.status).toBe(200);
    expect(session.sendAudio).toHaveBeenCalledWith(B);
  });

  it("drains admitted PCM before the end frame and rejects later windows", async () => {
    const { streamId, session } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);

    const deleted = await DELETE(deleteRequest(streamId), ctx);
    expect(deleted.status).toBe(200);
    expect(session.events).toEqual(["audio:AQI=", "end"]);

    const late = await POST(postRequest(streamId, B), ctx);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "stream_finalizing" } });
    expect(session.events).toEqual(["audio:AQI=", "end"]);
  });

  it("finalizes only after an overlapping POST has drained its audio", async () => {
    const { streamId, session } = await startBridge();

    // Gate the POST's body read so DELETE is dispatched while the POST is
    // still pending. The POST entered first, so DELETE must be ordered after
    // it rather than sending the end frame while its audio is in flight.
    let releaseBody!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const pending = postRequest(streamId, A);
    vi.spyOn(pending, "json").mockImplementation((async () => {
      await gate;
      return { streamId, audioBase64: A };
    }) as never);
    const post = POST(pending, ctx);
    const del = DELETE(deleteRequest(streamId), ctx);

    // Let the handlers reach their ordering waits; the end frame must not be
    // sent while the earlier POST is still pending.
    await delay(undefined, 0);
    expect(session.events).not.toContain("end");

    releaseBody();
    const [postResponse, deleteResponse] = await Promise.all([post, del]);
    expect(postResponse.status).toBe(200);
    expect(deleteResponse.status).toBe(200);
    expect(session.events).toEqual(["audio:AQI=", "end"]);

    // A window arriving after finalization is still rejected.
    const late = await POST(postRequest(streamId, B), ctx);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "stream_finalizing" } });
  });

  it("keeps the bridge open for the final transcript after turnComplete", async () => {
    const { streamId, session, reader, decoder } = await startBridge();
    expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);
    expect(session.close).not.toHaveBeenCalled();

    // turnComplete alone must not tear down the bridge.
    mocks.lastCallbacks?.onFinal?.();
    expect(session.close).not.toHaveBeenCalled();

    // The final transcript can still reach the client on the open SSE; the
    // DELETE timeout remains the bounded fallback.
    mocks.lastCallbacks?.onTranscript?.("final words");
    const { value } = await reader.read();
    expect(decoder.decode(value)).toContain("final words");
    expect(session.close).not.toHaveBeenCalled();
  });
});
