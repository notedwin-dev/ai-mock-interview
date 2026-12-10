import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    findUnique: vi.fn(),
    decideTurnCompletion: vi.fn(),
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
vi.mock("@/lib/db", () => ({ db: { userAccount: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/interview/generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/interview/generation")>();
  return { ...actual, assertComposedOwner: mocks.assertComposedOwner };
});
vi.mock("@/lib/providers/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/config")>();
  return { ...actual, resolveForOutboundCall: mocks.resolveForOutboundCall };
});
vi.mock("@/lib/interview/turn-decision", () => ({ decideTurnCompletion: mocks.decideTurnCompletion }));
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
// The gate suite owns its generation: an earlier ordering test intentionally
// leaves a stalled body-only POST on g1, which would block every later upload
// in that scope.
const STREAM_URL_GATE = "http://localhost/api/v1/interviews/composed-generation/gate/asr/stream";
const ctx = { params: Promise.resolve({ id: "g1" }) } as never;
const ctxG2 = { params: Promise.resolve({ id: "g2" }) } as never;
const ctxG3 = { params: Promise.resolve({ id: "g3" }) } as never;
const ctxOther = { params: Promise.resolve({ id: "other" }) } as never;
const ctxGate = { params: Promise.resolve({ id: "gate" }) } as never;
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

function postRequest(streamId: string, audioBase64: string, url = STREAM_URL) {
  return new Request(`${url}?streamId=${encodeURIComponent(streamId)}`, {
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
  return JSON.parse(decoder.decode(value).replace(/^data: /, "").trim()) as {
    type: string;
    text?: string;
    decisive?: boolean;
    revision?: number;
  };
}

/** handleFinal is async: let its mocked decision settle before reading SSE. */
async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function pcmWindow(bytes: number, fill = 1): string {
  return Buffer.alloc(bytes, fill).toString("base64");
}

/** ~600 ms of speech-level PCM, so the continued-speaking guard fires. */
function loudPcm(bytes = 19_200): string {
  const buffer = Buffer.alloc(bytes);
  for (let index = 0; index + 1 < bytes; index += 2) {
    buffer.writeInt16LE((index / 2) % 2 === 0 ? 5_000 : -5_000, index);
  }
  return buffer.toString("base64");
}

function consent(granted: boolean) {
  mocks.findUnique.mockResolvedValue({ audioProcessingConsentAt: granted ? new Date() : null });
}

const ADMIN_DECISIONS_KEY = "admin-decisions-key";

describe("composed ASR live-stream route", () => {
  beforeEach(() => {
    // The Decisions key is admin-configured platform config, never the
    // candidate's ASR key (GOOGLE_LIVE.apiKey).
    vi.stubEnv("DECISIONS_API_KEY", ADMIN_DECISIONS_KEY);
    // Bridges live in module state; signal provider close so each test starts
    // with a fresh stream budget (the route caps concurrent streams).
    for (const { callbacks } of mocks.opened) callbacks.onClose?.();
    vi.clearAllMocks();
    mocks.sessions.length = 0;
    mocks.opened.length = 0;
    mocks.requireApiAccount.mockResolvedValue({ account: { userId: USER } });
    mocks.assertComposedOwner.mockResolvedValue({ id: "g1", userId: USER });
    mocks.resolveForOutboundCall.mockResolvedValue(GOOGLE_LIVE);
    consent(false);
    mocks.decideTurnCompletion.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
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
    // Only the GET read the generation row; the audio windows did not.
    expect(mocks.assertComposedOwner).toHaveBeenCalledTimes(1);

    mocks.opened.at(-1)!.callbacks.onPartial?.("Hello");
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "Hello" });
    mocks.opened.at(-1)!.callbacks.onTranscript?.("Hello ");
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Hello" });
    mocks.opened.at(-1)!.callbacks.onFinal?.();
    expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
  });

  it("does not let the previous answer ride along with the next one", async () => {
    const { streamId, reader, decoder } = await startBridge();
    await POST(postRequest(streamId, A), ctx);

    mocks.opened.at(-1)!.callbacks.onTranscript?.("Mixed interview.");
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "Mixed interview.",
    });
    mocks.opened.at(-1)!.callbacks.onFinal?.();
    expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
    // No consent means no semantic gate, so the boundary itself is decisive.
    expect(await readEvent(reader, decoder)).toEqual({
      type: "final",
      decisive: true,
      revision: 1,
    });

    // The planner showed this shape: SMART emits the new answer in front of the
    // previous one, so committing the snapshot whole would send both as one turn.
    mocks.opened.at(-1)!.callbacks.onTranscript?.("Junior frontend engineer. Mixed interview.");
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "Junior frontend engineer.",
    });
  });

  it("rejects a relay from a different generation", async () => {
    const { streamId, session } = await startBridge();
    const foreign = await POST(postRequest(streamId, A), ctxOther);
    expect(foreign.status).toBe(404);
    expect(session.sendAudio).not.toHaveBeenCalled();
  });

  it("rejects a relay from a different signed-in candidate", async () => {
    const { streamId, session } = await startBridge();
    mocks.requireApiAccount.mockResolvedValueOnce({
      account: { userId: "44444444-4444-4444-8444-444444444444" },
    });

    const foreign = await POST(postRequest(streamId, A), ctx);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: { code: "generation_not_found" } });
    expect(session.sendAudio).not.toHaveBeenCalled();
  });

  it("rejects a relay after the bridge was cleaned up", async () => {
    const { streamId, session } = await startBridge();
    // GET verified the generation once; the audio path must not re-read it.
    expect(mocks.assertComposedOwner).toHaveBeenCalledTimes(1);
    mocks.opened.at(-1)!.callbacks.onClose?.();

    const late = await POST(postRequest(streamId, A), ctx);
    expect(late.status).toBe(404);
    expect(await late.json()).toMatchObject({ error: { code: "generation_not_found" } });
    expect(session.sendAudio).not.toHaveBeenCalled();
    expect(mocks.assertComposedOwner).toHaveBeenCalledTimes(1);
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

  it("caps concurrent stream opens at two per generation after the consent await", async () => {
    mocks.assertComposedOwner.mockImplementation(async (_userId: string, id: string) => ({
      id,
      userId: USER,
    }));
    consent(true);
    const url = "http://localhost/api/v1/interviews/composed-generation/concurrent/asr/stream";
    const concurrentCtx = { params: Promise.resolve({ id: "concurrent" }) } as never;

    // Hold every consent lookup so all three GETs pass the FIRST capacity count
    // before any of them has registered a stream. The recheck after the await
    // must still reject the third opener.
    let releaseLookups!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseLookups = resolve;
    });
    mocks.findUnique.mockImplementation(
      () => held.then(() => ({ audioProcessingConsentAt: new Date() })) as never,
    );

    const opens = [
      GET(new Request(url), concurrentCtx),
      GET(new Request(url), concurrentCtx),
      GET(new Request(url), concurrentCtx),
    ];
    await flush();
    await flush();
    releaseLookups();
    const responses = await Promise.all(opens);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 429]);
    expect(mocks.opened).toHaveLength(2);
  });

  it("frees a capacity slot as soon as the client closes a stream", async () => {
    mocks.assertComposedOwner.mockImplementation(async (_userId: string, id: string) => ({
      id,
      userId: USER,
    }));
    consent(true);
    const url = "http://localhost/api/v1/interviews/composed-generation/slotfree/asr/stream";
    const slotCtx = { params: Promise.resolve({ id: "slotfree" }) } as never;

    const first = await startBridge(url, slotCtx);
    const second = await startBridge(url, slotCtx);
    expect((await GET(new Request(url), slotCtx)).status).toBe(429);

    // Closing a stream ends its provider session, so it must release the slot at
    // once instead of holding it until the route's finalize cleanup timer. A
    // discard-restart cycle relies on this.
    expect((await DELETE(deleteRequest(first.streamId, url), slotCtx)).status).toBe(200);

    const reopened = await GET(new Request(url), slotCtx);
    expect(reopened.status).toBe(200);
    expect((await GET(new Request(url), slotCtx)).status).toBe(429);

    second.reader.cancel().catch(() => undefined);
    reopened.body?.cancel().catch(() => undefined);
  });

  it("waits for a finalizing session instead of refusing a restart", async () => {
    mocks.assertComposedOwner.mockImplementation(async (_userId: string, id: string) => ({
      id,
      userId: USER,
    }));
    consent(true);
    const url = "http://localhost/api/v1/interviews/composed-generation/bounded/asr/stream";
    const ctxBounded = { params: Promise.resolve({ id: "bounded" }) } as never;

    vi.useFakeTimers();
    try {
      const first = await startBridge(url, ctxBounded);
      const second = await startBridge(url, ctxBounded);
      // Live slots are a real concurrency limit: waiting cannot create one.
      expect((await GET(new Request(url), ctxBounded)).status).toBe(429);

      // Two discards leave both provider sockets finalizing. A restart must not
      // be refused while those sockets are about to close, so the handshake
      // waits instead of returning 429.
      expect((await DELETE(deleteRequest(first.streamId, url), ctxBounded)).status).toBe(200);
      expect((await DELETE(deleteRequest(second.streamId, url), ctxBounded)).status).toBe(200);

      let settled = false;
      const pending = GET(new Request(url), ctxBounded).then((response) => {
        settled = true;
        return response;
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(2500);
      expect((await pending).status).toBe(200);
      expect(mocks.opened).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("semantic turn-completion gate", () => {
    const startGate = () => startBridge(STREAM_URL_GATE, ctxGate);
    const postGate = (streamId: string, audio: string) =>
      POST(postRequest(streamId, audio, STREAM_URL_GATE), ctxGate);

    it("looks up consent server-side and sends the buffered audio to Decisions once", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      expect(mocks.findUnique).toHaveBeenCalledWith({
        where: { userId: USER },
        select: { audioProcessingConsentAt: true },
      });

      expect((await postGate(streamId, A)).status).toBe(200);
      expect((await postGate(streamId, B)).status).toBe(200);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("I have five years of experience.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);
      const call = mocks.decideTurnCompletion.mock.calls[0]![0] as {
        apiKey: string;
        pcmBase64: string;
        mimeType: string;
        transcript: string;
      };
      // Admin-configured platform key, NEVER the candidate's speech-recognition
      // key: the platform bears the cost.
      expect(call.apiKey).toBe(ADMIN_DECISIONS_KEY);
      expect(call.apiKey).not.toBe(GOOGLE_LIVE.apiKey);
      expect(call.mimeType).toBe("audio/l16");
      expect(call.transcript).toBe("I have five years of experience.");
      expect(Buffer.from(call.pcmBase64, "base64")).toEqual(
        Buffer.concat([Buffer.from(A, "base64"), Buffer.from(B, "base64")]),
      );
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "I have five years of experience.",
      });
      // The provider boundary arms the client's grace; only the second event
      // is decisive and commits immediately.
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", decisive: true, revision: 1 });
    });

    it("keeps the turn open with a partial when the decision says incomplete", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: false,
        scores: { is_turn_complete: 0.6, is_thinking_pause: 0.7, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onPartial?.("Still thinking");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      // Provider interim -> plain final (arms grace) -> gate's open-turn
      // partial (re-arms grace with the accumulated text). No decisive event.
      expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "Still thinking" });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "Still thinking",
        revision: 1,
      });
    });

    it("keeps the answer open while the candidate is still speaking", async () => {
      consent(true);
      let release: ((value: unknown) => void) | null = null;
      mocks.decideTurnCompletion.mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve as (value: unknown) => void;
          }) as never,
      );
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onPartial?.("I led the migration");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "I led the migration",
      });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // The candidate keeps talking while the gate is still running.
      await postGate(streamId, loudPcm());
      release!({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();

      // No decisive boundary: the next final judges the whole answer, so the
      // rest of it cannot land on the following question.
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "I led the migration",
        revision: 1,
      });
    });

    it("falls back to the plain final when the decision fails", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue(null); // timeout / rate limit / bad reply
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
    });

    it("never calls the gate when the candidate has not consented", async () => {
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      expect(mocks.decideTurnCompletion).not.toHaveBeenCalled();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
    });

    it("falls back when the consent lookup itself fails", async () => {
      mocks.findUnique.mockRejectedValueOnce(new Error("account database unavailable"));
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      expect(mocks.decideTurnCompletion).not.toHaveBeenCalled();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
    });

    it("bounds the rolling PCM buffer to the last eight seconds", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      // Nine 30 KB windows = 270 KB, more than the 256 KB (8 s) budget.
      for (let i = 1; i <= 9; i += 1) {
        await postGate(streamId, pcmWindow(30_000, i));
      }
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      const call = mocks.decideTurnCompletion.mock.calls[0]![0] as { pcmBase64: string };
      const audio = Buffer.from(call.pcmBase64, "base64");
      expect(audio.length).toBeLessThanOrEqual(8 * 16_000 * 2);
      expect(audio.length).toBe(8 * 30_000); // the oldest window was dropped
      expect(audio.includes(1)).toBe(false);
      expect(audio.includes(9)).toBe(true);
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", decisive: true, revision: 1 });
    });

    it("disables the gate when no admin-configured Decisions key exists", async () => {
      consent(true);
      vi.stubEnv("DECISIONS_API_KEY", "");
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();

      // No candidate key substitution: we simply keep the timed-grace fallback.
      expect(mocks.decideTurnCompletion).not.toHaveBeenCalled();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
    });

    it("clears the buffer after a decision so a second final cannot re-submit", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", decisive: true, revision: 1 });

      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);
      // A second provider final is still announced, with the next revision.
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
    });

    it("emits a later final while an earlier decision is still in flight", async () => {
      consent(true);
      interface Decision {
        complete: boolean;
        scores: { is_turn_complete: number; is_thinking_pause: number; is_filler_only: number };
        decidedAt: number;
      }
      let resolveDecision!: (value: Decision) => void;
      mocks.decideTurnCompletion.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveDecision = resolve;
          }),
      );
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // The gate has not answered yet. A second provider boundary must still
      // emit its plain final instead of being dropped by the in-flight guard.
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);

      // The stale decision stays bound to revision 1. It is no longer emitted:
      // the client ignores an older revision, and closing here would rewind the
      // open answer baseline. The next test covers the following final.
      resolveDecision({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);
    });
    it("does not resend the open answer when a final adds no new words", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: false,
        scores: { is_turn_complete: 0.5, is_thinking_pause: 0.7, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Add." });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "Add.",
        revision: 1,
      });

      // The next final repeats the same cumulative text: it has new audio but
      // no new words. The semantic decision still receives the open answer,
      // while the partial must stay suppressed instead of resending "Add.".
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
      expect(
        mocks.decideTurnCompletion.mock.calls.map(
          (call) => (call[0] as { transcript: string }).transcript,
        ),
      ).toEqual(["Add.", "Add."]);

      // Nothing was emitted between the two finals: the next event is the real
      // continuation transcript, not a stale partial.
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Ted." });
    });

    it("does not rewind the committed boundary when a stale shorter final arrives", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      const first = "I used Vue for the frontend.";
      const second = "I used Vue for the frontend. I wrote component tests.";
      const next = "I used Vue for the frontend. I wrote component tests. I deployed it.";

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.(first);
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: first });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 1,
      });

      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.(second);
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "I wrote component tests.",
      });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 2,
      });

      // A provider final re-sending the older, shorter cumulative must not move
      // the committed boundary backwards. It contains no new speech, so it
      // emits no transcript.
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.(first);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 3 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 3,
      });

      // The next genuine snapshot carries only its own new sentence, not the
      // already-committed tail replayed as this answer's opening.
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.(next);
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "I deployed it." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 4 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 4,
      });
      const lastDecision = mocks.decideTurnCompletion.mock.calls.at(-1)![0] as {
        transcript: string;
      };
      expect(lastDecision.transcript).toBe("I deployed it.");
    });

    it("reduces cumulative SMART finals to one delta per answer", async () => {
      consent(true);
      mocks.decideTurnCompletion.mockResolvedValue({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      const { streamId, reader, decoder } = await startGate();
      const cumulative = ["Add.", "Add. Ted.", "Add. Ted. 10.", "Add. Ted. 10. Supportive."];
      const deltas = ["Add.", "Ted.", "10.", "Supportive."];

      for (let index = 0; index < cumulative.length; index += 1) {
        await postGate(streamId, A);
        mocks.opened.at(-1)!.callbacks.onTranscript?.(cumulative[index]!);
        expect(await readEvent(reader, decoder)).toEqual({
          type: "transcript",
          text: deltas[index],
        });
        mocks.opened.at(-1)!.callbacks.onFinal?.();
        await flush();
        expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: index + 1 });
        expect(await readEvent(reader, decoder)).toEqual({
          type: "final",
          decisive: true,
          revision: index + 1,
        });
      }

      expect(
        mocks.decideTurnCompletion.mock.calls.map(
          (call) => (call[0] as { transcript: string }).transcript,
        ),
      ).toEqual(deltas);
    });

    it("judges an open turn with the whole answer, not just the newest final", async () => {
      consent(true);
      mocks.decideTurnCompletion
        .mockResolvedValueOnce({
          complete: false,
          scores: { is_turn_complete: 0.5, is_thinking_pause: 0.7, is_filler_only: 0.1 },
          decidedAt: 1,
        })
        .mockResolvedValueOnce({
          complete: true,
          scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
          decidedAt: 2,
        });
      const { streamId, reader, decoder } = await startGate();

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Add." });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "Add.",
        revision: 1,
      });

      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Ted." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 2,
      });
      expect(
        mocks.decideTurnCompletion.mock.calls.map(
          (call) => (call[0] as { transcript: string }).transcript,
        ),
      ).toEqual(["Add.", "Add. Ted."]);
    });

    it("keeps the whole open answer when a final arrives during an earlier decision", async () => {
      consent(true);
      interface Decision {
        complete: boolean;
        scores: { is_turn_complete: number; is_thinking_pause: number; is_filler_only: number };
        decidedAt: number;
      }
      let resolveFirst!: (value: Decision) => void;
      mocks.decideTurnCompletion
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce({
          complete: true,
          scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
          decidedAt: 2,
        });
      const { streamId, reader, decoder } = await startGate();

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Add." });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // The second final arrives while the first decision is still pending. It
      // belongs to the same open answer, not to a new baseline.
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Ted." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });

      resolveFirst({
        complete: false,
        scores: { is_turn_complete: 0.5, is_thinking_pause: 0.7, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted. 10.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "10." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 3 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 3,
      });
      expect(
        mocks.decideTurnCompletion.mock.calls.map(
          (call) => (call[0] as { transcript: string }).transcript,
        ),
      ).toEqual(["Add.", "Add. Ted. 10."]);
    });

    it("keeps the open answer when a second final has no PCM and no POST between", async () => {
      consent(true);
      interface Decision {
        complete: boolean;
        scores: { is_turn_complete: number; is_thinking_pause: number; is_filler_only: number };
        decidedAt: number;
      }
      let resolveFirst!: (value: Decision) => void;
      mocks.decideTurnCompletion
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce({
          complete: true,
          scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
          decidedAt: 2,
        });
      const { streamId, reader, decoder } = await startGate();

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Add." });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // A second provider final arrives before any new PCM is posted. The first
      // decision detached the buffer and is still pending, so this final has an
      // empty audio window; it must stay part of the open answer instead of
      // closing (and rewinding) the answer baseline.
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Ted." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);

      resolveFirst({
        complete: false,
        scores: { is_turn_complete: 0.5, is_thinking_pause: 0.7, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();

      // The continuation's decision must still judge the whole open answer, not
      // only the words spoken after the second final.
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted. 10.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "10." });
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 3 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "final",
        decisive: true,
        revision: 3,
      });
      const lastDecision = mocks.decideTurnCompletion.mock.calls.at(-1)![0] as {
        transcript: string;
        pcmBase64: string;
      };
      expect(lastDecision.transcript).toBe("Add. Ted. 10.");
      expect(Buffer.from(lastDecision.pcmBase64, "base64")).toEqual(Buffer.from(B, "base64"));
    });

    it("does not rewind the open answer when a stale decision completes", async () => {
      consent(true);
      interface Decision {
        complete: boolean;
        scores: { is_turn_complete: number; is_thinking_pause: number; is_filler_only: number };
        decidedAt: number;
      }
      let resolveFirst!: (value: Decision) => void;
      mocks.decideTurnCompletion
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockResolvedValueOnce({
          complete: false,
          scores: { is_turn_complete: 0.5, is_thinking_pause: 0.7, is_filler_only: 0.1 },
          decidedAt: 2,
        });
      const { streamId, reader, decoder } = await startGate();
      const C = "BQY=";

      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add.");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Add." });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // A newer final arrives while the first decision is pending. Its audio
      // must remain available for the next decision, not be discarded.
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Ted." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });

      // A late decision for revision 1 is stale: it must not advance the
      // baseline to "Add." or emit a decisive event the client will ignore.
      resolveFirst({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();

      await postGate(streamId, C);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Add. Ted. 10.");
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "10." });
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 3 });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "10.",
        revision: 3,
      });

      expect(
        mocks.decideTurnCompletion.mock.calls.map(
          (call) => (call[0] as { transcript: string }).transcript,
        ),
      ).toEqual(["Add.", "Add. Ted. 10."]);
      const lastDecision = mocks.decideTurnCompletion.mock.calls.at(-1)![0] as {
        pcmBase64: string;
      };
      expect(Buffer.from(lastDecision.pcmBase64, "base64")).toEqual(
        Buffer.concat([Buffer.from(B, "base64"), Buffer.from(C, "base64")]),
      );
    });

    it("never publishes a superseded decision's partial", async () => {
      consent(true);
      interface Decision {
        complete: boolean;
        scores: { is_turn_complete: number; is_thinking_pause: number; is_filler_only: number };
        decidedAt: number;
      }
      let resolveDecision!: (value: Decision) => void;
      mocks.decideTurnCompletion.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveDecision = resolve;
          }),
      );
      const { streamId, reader, decoder } = await startGate();
      await postGate(streamId, A);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("First answer");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "First answer" });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 1 });

      // A second utterance supersedes revision 1 while its decision is pending.
      await postGate(streamId, B);
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Second answer");
      mocks.opened.at(-1)!.callbacks.onFinal?.();
      await flush();
      expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: "Second answer" });
      expect(await readEvent(reader, decoder)).toEqual({ type: "final", revision: 2 });

      resolveDecision({
        complete: false,
        scores: { is_turn_complete: 0.5, is_thinking_pause: 0.4, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await flush();

      // The gate answered for revision 1, whose text the newer final already
      // superseded. Publishing it would overwrite the newer draft, so the next
      // event must be the next real transcript, not "First answer".
      mocks.opened.at(-1)!.callbacks.onTranscript?.("Second answer continued");
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "continued",
      });
    });
  });
});
