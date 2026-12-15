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

interface OpenedBridge {
  session: FakeSession;
  callbacks: FakeCallbacks;
}

const mocks = vi.hoisted(() => {
  const sessions: FakeSession[] = [];
  // Every bridge keeps its own callbacks: opening bridge B must not overwrite
  // bridge A's teardown hook, or A would stay registered under the shared id.
  const opened: OpenedBridge[] = [];
  return {
    context: vi.fn(),
    resolveForOutboundCall: vi.fn(),
    getDecisionsApiKey: vi.fn(),
    decideTurnCompletion: vi.fn(),
    decideBargeIn: vi.fn(),
    findUnique: vi.fn(),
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
    const session = mocks.makeSession();
    mocks.opened.push({ session, callbacks });
    callbacks.onReady?.();
    return session;
  },
}));
vi.mock("@/lib/interview/decisions-env", () => ({
  getDecisionsApiKey: mocks.getDecisionsApiKey,
}));
vi.mock("@/lib/interview/turn-decision", () => ({
  decideTurnCompletion: mocks.decideTurnCompletion,
  decideBargeIn: mocks.decideBargeIn,
  DECISION_TIMEOUT_MS: 10_000,
}));
vi.mock("@/lib/db", () => ({
  db: { userAccount: { findUnique: mocks.findUnique } },
}));

import { DELETE, GET, POST, PUT } from "./route";

const TOKEN = "t".repeat(43);
const STREAM_URL = "http://localhost/api/v1/interviews/invitations/tok/asr/stream";
const ctx = { params: Promise.resolve({ token: TOKEN }) } as never;
// A well-formed but different invitation token: its hash must not open or
// control a bridge that another token opened.
const ctxOtherToken = { params: Promise.resolve({ token: "u".repeat(43) }) } as never;
const interview = { sessionId: "s1", userId: "owner-1", status: "active" };
// Distinct 4-char, even-byte-count PCM windows.
const A = "AQI=";
const B = "AwQ=";

function getRequest() {
  return new Request(STREAM_URL);
}
function postRequest(streamId: string, audioBase64: string, options?: { urlStreamId?: boolean }) {
  // The relay URL supplies the ordering key before the body is read. The
  // opt-out keeps a legacy body-only client covered by the compatibility path.
  const url =
    options?.urlStreamId === false
      ? STREAM_URL
      : `${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`;
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ streamId, audioBase64 }),
  });
}
function deleteRequest(streamId: string) {
  return new Request(`${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`, { method: "DELETE" });
}
function putRequest(streamId: string, speaking: boolean, sequence?: number) {
  const body = sequence === undefined ? { streamId, speaking } : { streamId, speaking, sequence };
  return new Request(STREAM_URL, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
/** ~300 ms of 16 kHz mono s16le PCM, enough for an early barge-in decision. */
const BARGE_PCM = Buffer.alloc(9_600, 1).toString("base64");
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

async function readRawEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
): Promise<unknown> {
  const { value } = await reader.read();
  return JSON.parse(decoder.decode(value).replace(/^data: /, "").trim());
}

/**
 * Read the next answer-bearing event (`partial` or `transcript`). Provider
 * boundary markers (`final`, `holding`) are consumed transparently so tests
 * about answer text do not have to repeat them; the boundary protocol itself
 * is asserted with `readRawEvent` in the dedicated tests below.
 */
async function readEvent(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
): Promise<unknown> {
  for (;;) {
    const event = (await readRawEvent(reader, decoder)) as { type?: unknown };
    if (event.type === "final" || event.type === "holding") continue;
    return event;
  }
}

describe("ASR live-stream route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.length = 0;
    mocks.opened.length = 0;
    mocks.context.mockResolvedValue(interview);
    mocks.resolveForOutboundCall.mockResolvedValue({
      providerName: "google",
      providerType: "preset",
      baseUrl: "https://generativelanguage.googleapis.com",
      modelId: "gemini-3.5-transcribe-live",
      apiKey: "k",
    });
    mocks.getDecisionsApiKey.mockReturnValue("decision-key");
    mocks.findUnique.mockResolvedValue({ audioProcessingConsentAt: new Date() });
    mocks.decideTurnCompletion.mockResolvedValue({
      complete: true,
      scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
      decidedAt: 1,
    });
    mocks.decideBargeIn.mockResolvedValue(null);
  });

  afterEach(() => {
    // Provider close drives the shared teardown path, clearing timers and
    // abort listeners for *every* bridge — with two bridges under one
    // interview, a single overwritten reference would leave one registered.
    for (const bridge of mocks.opened) bridge.callbacks.onClose?.();
  });

  it("keeps arrival order when an earlier POST has a slow body read", async () => {
    const { streamId, session } = await startBridge();
    const order: string[] = [];
    session.sendAudio.mockImplementation((audio: string) => {
      session.events.push(audio);
      order.push(audio);
    });

    // The first window arrives first but its body read is slow.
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

  it("still guards a failed lookup when the bridge is opened", async () => {
    mocks.context.mockRejectedValueOnce(new Error("lookup failed"));

    const failed = await GET(getRequest(), ctx);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ error: { code: "internal_error" } });
  });

  it("relays an audio window without re-reading the interview row", async () => {
    const { streamId, session } = await startBridge();
    // The open (GET) is the only database read on this path.
    mocks.context.mockClear();

    const relayed = await POST(postRequest(streamId, A), ctx);
    expect(relayed.status).toBe(200);
    expect(await relayed.json()).toEqual({ ok: true });
    expect(mocks.context).not.toHaveBeenCalled();
    expect(session.events).toEqual(["audio:AQI="]);
  });

  it("refuses an audio window sent under another invitation token", async () => {
    const { streamId, session } = await startBridge();
    mocks.context.mockClear();

    const foreign = await POST(postRequest(streamId, A), ctxOtherToken);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(session.sendAudio).not.toHaveBeenCalled();
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it("refuses an audio window after the bridge was cleaned up", async () => {
    const { streamId, session } = await startBridge();
    // A provider close runs the shared teardown, dropping the in-memory entry.
    mocks.opened[0]?.callbacks.onClose?.();
    mocks.context.mockClear();

    const late = await POST(postRequest(streamId, B), ctx);
    expect(late.status).toBe(404);
    expect(await late.json()).toMatchObject({ error: { code: "invitation_not_found" } });
    expect(session.sendAudio).not.toHaveBeenCalled();
    expect(mocks.context).not.toHaveBeenCalled();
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
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);
    expect(session.close).not.toHaveBeenCalled();

    // turnComplete alone must not tear down the bridge.
    mocks.opened[0]?.callbacks.onFinal?.();
    expect(session.close).not.toHaveBeenCalled();

    // The final transcript can still reach the client on the open SSE; the
    // DELETE timeout remains the bounded fallback.
    mocks.opened[0]?.callbacks.onTranscript?.("final words");
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "final words",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "final words",
    });
    expect(session.close).not.toHaveBeenCalled();
  });

  it("emits a decisive final exactly when the semantic gate completes an answer", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    callbacks.onTranscript?.("I used React.");
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I used React.",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I used React.",
    });
    // The client waits for this boundary before submitting the answer.
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "final",
      decisive: true,
      revision: 1,
    });
  });

  it("emits a decisive final for a boundary committed without the semantic gate", async () => {
    mocks.getDecisionsApiKey.mockReturnValue(null);
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    callbacks.onTranscript?.("fallback answer");
    callbacks.onFinal?.();
    await delay(undefined, 200);

    // The documented no-gate fallback still publishes a decisive boundary, so
    // the client does not have to guess when the answer is complete.
    expect(mocks.decideTurnCompletion).not.toHaveBeenCalled();
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "fallback answer",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "fallback answer",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "final",
      decisive: true,
      revision: 1,
    });
  });

  it("emits a decisive final when teardown flushes an answer the gate left open", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    mocks.decideTurnCompletion.mockResolvedValueOnce({
      complete: false,
      scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
      decidedAt: 1,
    });

    callbacks.onTranscript?.("half an answer");
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "half an answer",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "holding",
      revision: 1,
    });

    // No provider boundary can arrive after teardown: the close-time flush
    // must publish the transcript together with its decisive final.
    callbacks.onClose?.();
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "half an answer",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "final",
      decisive: true,
      revision: 1,
    });
  });

  it("emits one transcript for cumulative input chunks", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    // Google emits several cumulative inputTranscription chunks per
    // utterance. They are captions until the provider closes the turn.
    callbacks.onTranscript?.("Hello");
    callbacks.onTranscript?.("Hello world");
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "Hello" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "Hello world",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "Hello world",
    });
  });

  it("strips the already-committed prefix from a cumulative SMART final", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    callbacks.onTranscript?.("I used Vue for the frontend.");
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I used Vue for the frontend.",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I used Vue for the frontend.",
    });

    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.(
      "I used Vue for the frontend. I wrote tests for the components.",
    );
    callbacks.onFinal?.();
    await delay(undefined, 200);

    // The provider repeats the whole session on the second final. Only its new
    // tail may become the second answer.
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I wrote tests for the components.",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I wrote tests for the components.",
    });
  });

  it("does not let a re-sent older cumulative become another answer", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const first = "Recently I have been building a project called IMIS.";
    const second = "IMIS is an AI mock interview system, and I am the solo developer.";

    callbacks.onTranscript?.(first);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: first });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: first });

    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.(`${first} ${second}`);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: second });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: second });

    // The provider re-sends the cumulative as it stood before the second
    // answer (a stale or rolled-back hypothesis). Every word of it was already
    // committed, so it must not become a third answer and must not move the
    // provider cursor backwards.
    callbacks.onTranscript?.(first);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const third = "We also reviewed pull requests together.";
    callbacks.onTranscript?.(`${first} ${second} ${third}`);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    // Nothing was emitted for the replay: the third answer follows the second
    // directly and contains only its own words.
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: third });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: third });
  });

  it("reduces a revised cumulative to only the new tail", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const committed =
      "I used Vue for the frontend and wrote component tests for the whole design system.";

    callbacks.onTranscript?.(committed);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: committed });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: committed });

    // SMART re-decodes the committed words as context grows: the answer is the
    // same, but one earlier word changed, so an exact prefix match is gone and
    // the whole session transcript must not replay as the next answer.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    const tail = "I also reviewed pull requests.";
    callbacks.onTranscript?.(
      `I used React for the frontend and wrote component tests for the whole design system. ${tail}`,
    );
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: tail });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: tail });
  });

  it("keeps the whole answer when the provider restarts its cumulative", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const committed = "I used Vue for the frontend and wrote component tests.";

    callbacks.onTranscript?.(committed);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: committed });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: committed });

    // The provider dropped its cumulative text and started a new transcript
    // buffer. This answer shares nothing with the committed one, so all of it
    // is new speech.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    const restarted = "My favourite framework is React because the ecosystem is mature.";
    callbacks.onTranscript?.(restarted);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: restarted });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: restarted });
  });

  it("keeps a short restarted answer that prefixes the committed one", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const committed = "I used React for the frontend and wrote component tests.";

    callbacks.onTranscript?.(committed);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: committed });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: committed });

    // A restarted answer can be shorter than, and a prefix of, what was already
    // committed. It is new speech, not a replay: dropping it would lose the
    // answer entirely.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    const restarted = "I used React.";
    callbacks.onTranscript?.(restarted);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: restarted });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: restarted });
  });

  it("replaces unsettled text with a shorter SMART snapshot", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const draft = "I built the service with React.";
    const corrected = "I built the service.";

    callbacks.onTranscript?.(draft);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: draft });

    // SMART self-corrects by retracting words it has not settled yet. The
    // shorter snapshot is authoritative, so the finalized answer must not keep
    // the retracted words.
    callbacks.onTranscript?.(corrected);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: corrected });

    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: corrected });
  });

  it("keeps a restarted answer whose opening overlaps the committed suffix", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const committed = "For the frontend I wrote component tests for the whole design system.";

    callbacks.onTranscript?.(committed);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: committed });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: committed });

    // The restarted answer begins with the committed suffix. Anchoring on that
    // run before checking the opening would trim the start of the new answer.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    const restarted =
      "I wrote component tests for the whole design system. I also reviewed pull requests.";
    callbacks.onTranscript?.(restarted);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: restarted });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: restarted });
  });

  it("strips the previous answer when the provider puts it at the end", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    const previous = "Mixed interview.";

    callbacks.onTranscript?.(previous);
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: previous });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: previous });

    // The provider re-sends the previous answer after the new one instead of
    // before it. Committing the snapshot whole would attribute both answers to
    // this turn.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    const answer = "Junior frontend engineer.";
    callbacks.onTranscript?.(`${answer} ${previous}`);
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: answer });
    expect(await readEvent(reader, decoder)).toEqual({ type: "transcript", text: answer });
  });

  it("keeps repeated opening words when a finalized delta follows an incomplete segment", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    mocks.decideTurnCompletion
      .mockResolvedValueOnce({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      })
      .mockResolvedValueOnce({
        complete: false,
        scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
        decidedAt: 2,
      })
      .mockResolvedValueOnce({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 3,
      });

    callbacks.onTranscript?.("I used React.");
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I used React.",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I used React.",
    });

    // The second segment is incomplete and stays open.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.("I used React. I used Vue");
    callbacks.onFinal?.();
    await delay(undefined, 200);
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I used Vue",
    });

    // SMART's delta repeats the opening words of the open answer. They are
    // sequential finalized speech, not a cumulative replacement.
    callbacks.onTranscript?.("I used React. I used Vue. I used Vue for two years.");
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I used Vue I used Vue for two years.",
    });
    callbacks.onFinal?.();
    await delay(undefined, 200);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ transcript: "I used Vue I used Vue for two years." }),
    );
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I used Vue I used Vue for two years.",
    });
  });

  it("keeps an incomplete answer open and combines the next segment", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;
    mocks.decideTurnCompletion
      .mockResolvedValueOnce({
        complete: false,
        scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
        decidedAt: 1,
      })
      .mockResolvedValueOnce({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 2,
      });

    callbacks.onTranscript?.("I was saying");
    callbacks.onFinal?.();
    await delay(undefined, 200);

    // The semantic gate says the answer is still in progress. The only
    // caption is the one the provider partial already showed; an incomplete
    // decision must not re-emit it.
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I was saying",
    });
    // The gate kept the answer open, and the server says so: the client must
    // not commit a half-spoken answer on its own deadline.
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "holding",
      revision: 1,
    });

    callbacks.onTranscript?.("and then I finished");
    callbacks.onFinal?.();
    await delay(undefined, 200);

    // The second segment is combined with the first, then committed once.
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I was saying and then I finished",
    });
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "I was saying and then I finished",
    });
    // The gate completed the combined answer: one decisive boundary.
    expect(await readRawEvent(reader, decoder)).toEqual({
      type: "final",
      decisive: true,
      revision: 2,
    });
    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ transcript: "I was saying and then I finished" }),
    );
  });

  it("keeps a final that arrives while the previous decision is pending", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    let releaseFirst!: (value: unknown) => void;
    mocks.decideTurnCompletion.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseFirst = resolve;
      }),
    );
    mocks.decideTurnCompletion.mockResolvedValueOnce({
      complete: true,
      scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
      decidedAt: 2,
    });

    callbacks.onTranscript?.("first answer");
    callbacks.onFinal?.();
    await delay(undefined, 150); // decision A is now waiting on the provider

    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.("second answer");
    callbacks.onFinal?.();
    // Decision A completes inside B's 100 ms settle window. B's text and PCM
    // must survive A's commit and still reach the gate as their own answer.
    releaseFirst({
      complete: true,
      scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
      decidedAt: 1,
    });
    await delay(undefined, 250);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ transcript: "second answer", pcmBase64: B }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "first answer second answer",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "first answer",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "second answer",
    });
  });

  it("keeps the next segment's PCM out of the previous answer's decision", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    callbacks.onTranscript?.("first answer");
    callbacks.onFinal?.();
    // B's first PCM window arrives inside A's 100 ms settle window, before A's
    // decision snapshot is taken. It belongs to B and must not be committed.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    await delay(undefined, 150);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ transcript: "first answer", pcmBase64: A }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "first answer",
    });

    callbacks.onTranscript?.("second answer");
    callbacks.onFinal?.();
    await delay(undefined, 150);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ transcript: "second answer", pcmBase64: B }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "second answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "second answer",
    });
  });

  it("does not let a second final steal the next segment's PCM", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    callbacks.onTranscript?.("first answer");
    callbacks.onFinal?.();
    // B's PCM arrives inside A's settle window and belongs to B.
    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    // A second final arrives before the settle timer fires. Only the first
    // boundary may freeze PCM; this one must not pull B into A or clear it.
    callbacks.onFinal?.();
    await delay(undefined, 150);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ transcript: "first answer", pcmBase64: A }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "first answer",
    });

    callbacks.onTranscript?.("second answer");
    callbacks.onFinal?.();
    await delay(undefined, 150);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ transcript: "second answer", pcmBase64: B }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "second answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "second answer",
    });
  });

  it("keeps A's complete decision when B's final settles first", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    let releaseFirst!: (value: unknown) => void;
    mocks.decideTurnCompletion.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseFirst = resolve;
      }),
    );

    callbacks.onTranscript?.("first answer");
    callbacks.onFinal?.();
    await delay(undefined, 150); // A's decision is pending

    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.("second answer");
    callbacks.onFinal?.();
    // B's settle timer fires while A is still pending. B must wait in its own
    // segment instead of merging into and invalidating A's result.
    await delay(undefined, 200);
    expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);

    releaseFirst({
      complete: true,
      scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
      decidedAt: 1,
    });
    await delay(undefined, 200);

    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ transcript: "first answer", pcmBase64: A }),
    );
    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ transcript: "second answer", pcmBase64: B }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "first answer second answer",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "first answer",
    });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "second answer",
    });
  });

  it("combines a queued segment only when A's decision is incomplete", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
    const callbacks = mocks.opened[0]!.callbacks;

    let releaseFirst!: (value: unknown) => void;
    mocks.decideTurnCompletion.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseFirst = resolve;
      }),
    );

    callbacks.onTranscript?.("first answer");
    callbacks.onFinal?.();
    await delay(undefined, 150); // A's decision is pending

    expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
    callbacks.onTranscript?.("second answer");
    callbacks.onFinal?.();
    await delay(undefined, 200); // B is queued behind A

    releaseFirst({
      complete: false,
      scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
      decidedAt: 1,
    });
    await delay(undefined, 200);

    // Incomplete A means the next segment is a continuation of the answer:
    // the gate must hear both segments and their PCM, in capture order.
    expect(mocks.decideTurnCompletion).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        transcript: "first answer second answer",
        pcmBase64: Buffer.concat([Buffer.from(A, "base64"), Buffer.from(B, "base64")]).toString(
          "base64",
        ),
      }),
    );
    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first answer" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "first answer second answer",
    });
    // A's incomplete result must not replace the newest caption (which already
    // includes B) with one built from A alone.
    expect(await readEvent(reader, decoder)).toEqual({
      type: "transcript",
      text: "first answer second answer",
    });
  });

  it("does not let reap() clear a closed bridge whose final decision is pending", async () => {
    vi.useFakeTimers();
    try {
      const first = await startBridge();
      expect((await POST(postRequest(first.streamId, A), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      let release!: (value: unknown) => void;
      mocks.decideTurnCompletion.mockImplementationOnce(
        () => new Promise((resolve) => {
          release = resolve;
        }),
      );

      callbacks.onTranscript?.("final answer");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(100); // decision starts

      // The provider closed cleanly before its deferred cleanup ran.
      first.session.closed = true;
      callbacks.onClose?.();

      // Another room opens a stream; its GET calls reap().
      const second = await startBridge();
      expect(second.streamId).not.toBe(first.streamId);
      await vi.advanceTimersByTimeAsync(200);
      expect(first.session.close).not.toHaveBeenCalled();

      release({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await vi.advanceTimersByTimeAsync(200);

      expect(await readEvent(first.reader, first.decoder)).toEqual({
        type: "partial",
        text: "final answer",
      });
      expect(await readEvent(first.reader, first.decoder)).toEqual({
        type: "transcript",
        text: "final answer",
      });
      expect(first.session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes the last finalized answer when an incomplete decision is closed", async () => {
    vi.useFakeTimers();
    try {
      const { streamId, session, reader, decoder } = await startBridge();
      expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      mocks.decideTurnCompletion.mockResolvedValueOnce({
        complete: false,
        scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
        decidedAt: 1,
      });

      callbacks.onTranscript?.("unfinished answer");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(200); // incomplete: partial only

      expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);
      await vi.advanceTimersByTimeAsync(2_000); // finalize timer

      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "unfinished answer",
      });
      // The close-time commit policy: never drop the finalized answer.
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "unfinished answer",
      });
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes finalized segments before the terminal error when the provider fails mid-decision", async () => {
    vi.useFakeTimers();
    try {
      const { streamId, session, reader, decoder } = await startBridge();
      expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      let releaseDecision!: (value: unknown) => void;
      mocks.decideTurnCompletion.mockImplementationOnce(
        () => new Promise((resolve) => {
          releaseDecision = resolve;
        }),
      );

      callbacks.onTranscript?.("unfinished answer");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(150); // settle window -> decision pending
      expect(mocks.decideTurnCompletion).toHaveBeenCalledTimes(1);

      callbacks.onError?.("provider failed");
      // The failure must not discard the finalized segment or fence the
      // decision; let it settle incomplete so cleanup has to flush the answer.
      releaseDecision({
        complete: false,
        scores: { is_turn_complete: 0.4, is_thinking_pause: 0.8, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await vi.advanceTimersByTimeAsync(500);

      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "unfinished answer",
      });
      // The transcript arrives before the error that makes the client close.
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "unfinished answer",
      });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "error",
        message: "provider failed",
      });
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes all finalized segments when deferred finalization hits its deadline", async () => {
    vi.useFakeTimers();
    try {
      const { streamId, session, reader, decoder } = await startBridge();
      expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      mocks.decideTurnCompletion.mockImplementationOnce(() => new Promise(() => undefined));

      callbacks.onTranscript?.("first part");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(150); // A's decision never returns

      expect((await POST(postRequest(streamId, B), ctx)).status).toBe(200);
      callbacks.onTranscript?.("second part");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(150); // B queued behind A

      expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);
      // DELETE's 2 s fallback defers until the decision deadline, then commits.
      await vi.advanceTimersByTimeAsync(12_200);

      expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "first part" });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "first part second part",
      });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "first part second part",
      });
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers finalize cleanup until a late final answer is decided", async () => {
    vi.useFakeTimers();
    try {
      const { streamId, session, reader, decoder } = await startBridge();
      expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
      expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      let release!: (value: unknown) => void;
      mocks.decideTurnCompletion.mockImplementationOnce(
        () => new Promise((resolve) => {
          release = resolve;
        }),
      );

      callbacks.onTranscript?.("late answer");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(100); // settle window -> decision starts

      // DELETE's 2 s fallback would otherwise clear the buffered answer here.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(session.close).not.toHaveBeenCalled();

      release({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await vi.advanceTimersByTimeAsync(100);

      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "late answer",
      });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "late answer",
      });
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a final decision finish when the provider closes during it", async () => {
    vi.useFakeTimers();
    try {
      const { streamId, session, reader, decoder } = await startBridge();
      expect((await POST(postRequest(streamId, A), ctx)).status).toBe(200);
      const callbacks = mocks.opened[0]!.callbacks;

      let release!: (value: unknown) => void;
      mocks.decideTurnCompletion.mockImplementationOnce(
        () => new Promise((resolve) => {
          release = resolve;
        }),
      );

      callbacks.onTranscript?.("closing answer");
      callbacks.onFinal?.();
      await vi.advanceTimersByTimeAsync(100); // settle window -> decision starts

      // The provider's close follows its final frame by a few milliseconds.
      callbacks.onClose?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(session.close).not.toHaveBeenCalled();

      release({
        complete: true,
        scores: { is_turn_complete: 0.9, is_thinking_pause: 0.1, is_filler_only: 0.1 },
        decidedAt: 1,
      });
      await vi.advanceTimersByTimeAsync(100);

      expect(await readEvent(reader, decoder)).toEqual({
        type: "partial",
        text: "closing answer",
      });
      expect(await readEvent(reader, decoder)).toEqual({
        type: "transcript",
        text: "closing answer",
      });
      expect(session.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps same-stream order when the earlier body read is stalled", async () => {
    const { streamId, session } = await startBridge();
    const order: string[] = [];
    session.sendAudio.mockImplementation((audio: string) => {
      order.push(audio);
    });

    let releaseBody!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const stalled = postRequest(streamId, A);
    vi.spyOn(stalled, "json").mockImplementation((async () => {
      await gate;
      return { streamId, audioBase64: A };
    }) as never);

    // Both POSTs carry the stream id in the relay URL, so the first one
    // reserves its rank before its body read stalls. The later window must
    // not overtake it just because its own body is already available.
    const slow = POST(stalled, ctx);
    const fast = POST(postRequest(streamId, B), ctx);

    await delay(undefined, 0);
    expect(order).toEqual([]);

    releaseBody();
    const [slowResponse, fastResponse] = await Promise.all([slow, fast]);
    expect(slowResponse.status).toBe(200);
    expect(fastResponse.status).toBe(200);
    expect(order).toEqual([A, B]);
  });

  it("finalizes an unrelated stream while another stream's body read is stalled", async () => {
    const { streamId: aId, session: aSession } = await startBridge();
    const { streamId: bId, session: bSession } = await startBridge();

    let releaseBody!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const stalledA = postRequest(aId, A);
    vi.spyOn(stalledA, "json").mockImplementation((async () => {
      await gate;
      return { streamId: aId, audioBase64: A };
    }) as never);

    const slowA = POST(stalledA, ctx);
    await delay(undefined, 0); // A's rank is reserved; its body is still gated.

    const delB = DELETE(deleteRequest(bId), ctx);
    expect((await delB).status).toBe(200);
    // The end frame for B must not wait for A's stalled body read.
    expect(bSession.events).toEqual(["end"]);
    expect(aSession.events).toEqual([]);

    releaseBody();
    expect((await slowA).status).toBe(200);
    expect(aSession.events).toEqual(["audio:AQI="]);
  });

  it("returns unavailable when the bridge tears down while DELETE waits", async () => {
    const { streamId, session } = await startBridge();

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
    await delay(undefined, 0);
    const del = DELETE(deleteRequest(streamId), ctx);
    await delay(undefined, 0);

    // An abort tears the bridge down while DELETE is still behind the POST.
    mocks.opened[0]?.callbacks.onClose?.();
    expect(session.closed).toBe(true);

    releaseBody();
    const [postResponse, deleteResponse] = await Promise.all([post, del]);
    expect(postResponse.status).toBe(404);
    expect(deleteResponse.status).toBe(409);
    expect(await deleteResponse.json()).toMatchObject({ error: { code: "stream_unavailable" } });
    expect(session.endAudioStream).not.toHaveBeenCalled();
  });

  it("rejects a body stream id that does not match the relay URL", async () => {
    const { streamId, session } = await startBridge();
    const request = new Request(`${STREAM_URL}?streamId=${encodeURIComponent(streamId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ streamId: crypto.randomUUID(), audioBase64: A }),
    });

    const response = await POST(request, ctx);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_input" } });
    expect(session.sendAudio).not.toHaveBeenCalled();
  });

  it("still accepts a body-only stream id from a legacy client", async () => {
    const { streamId, session } = await startBridge();
    const response = await POST(postRequest(streamId, A, { urlStreamId: false }), ctx);
    expect(response.status).toBe(200);
    expect(session.events).toEqual(["audio:AQI="]);
  });

  it("emits a yield when the interviewer is speaking and the partial takes the turn", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.decideBargeIn.mockResolvedValueOnce({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 1,
    });

    mocks.opened[0]!.callbacks.onPartial?.("I actually think that...");
    await delay(undefined, 50);

    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);
    expect(mocks.decideBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "decision-key",
        mimeType: "audio/l16",
        transcript: "I actually think that...",
      }),
    );
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I actually think that...",
    });
    expect(await readEvent(reader, decoder)).toEqual({ type: "yield" });
  });

  it("invalidates a pending barge decision when the interviewer stops speaking", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);

    let releaseDecision!: (value: unknown) => void;
    mocks.decideBargeIn.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseDecision = resolve;
      }),
    );
    mocks.opened[0]!.callbacks.onPartial?.("I was saying something");
    await delay(undefined, 10);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);

    // Playback stopped while the classifier was still running.
    expect((await PUT(putRequest(streamId, false), ctx)).status).toBe(204);
    releaseDecision({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 1,
    });
    await delay(undefined, 50);

    // No yield was queued: the next event is the next segment's caption.
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I was saying something",
    });
    mocks.opened[0]!.callbacks.onTranscript?.("next answer");
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "next answer",
    });
  });

  it("does not accelerate the barge retry with extra PCM", async () => {
    vi.useFakeTimers();
    try {
      const { streamId } = await startBridge();
      expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
      expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);

      mocks.decideBargeIn
        .mockResolvedValueOnce({
          yield: false,
          scores: { is_backchannel: 0.9, is_taking_turn: 0.1 },
          decidedAt: 1,
        })
        .mockResolvedValueOnce({
          yield: true,
          scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
          decidedAt: 2,
        });

      const callbacks = mocks.opened[0]!.callbacks;
      callbacks.onPartial?.("first thought");
      await vi.advanceTimersByTimeAsync(10);
      expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);
      expect(mocks.decideBargeIn).toHaveBeenLastCalledWith(
        expect.objectContaining({ transcript: "first thought" }),
      );

      // PCM during the retry window must leave the 1200 ms timer alone.
      expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
      await vi.advanceTimersByTimeAsync(10);
      expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);

      // A richer partial before the retry is the text that gets evaluated.
      callbacks.onPartial?.("first thought and more");
      await vi.advanceTimersByTimeAsync(1_200);
      expect(mocks.decideBargeIn).toHaveBeenCalledTimes(2);
      expect(mocks.decideBargeIn).toHaveBeenLastCalledWith(
        expect.objectContaining({ transcript: "first thought and more" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start an early decision during mic-off finalization", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    expect((await DELETE(deleteRequest(streamId), ctx)).status).toBe(200);

    const callbacks = mocks.opened[0]!.callbacks;
    callbacks.onPartial?.("late interruption");
    await delay(undefined, 100);

    expect(mocks.decideBargeIn).not.toHaveBeenCalled();
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "late interruption",
    });

    // Final transcripts during the flush still reach the client.
    callbacks.onTranscript?.("final answer");
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "final answer",
    });
  });

  it("does not emit yield for a backchannel", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.decideBargeIn.mockResolvedValueOnce({
      yield: false,
      scores: { is_backchannel: 0.9, is_taking_turn: 0.1 },
      decidedAt: 1,
    });

    const callbacks = mocks.opened[0]!.callbacks;
    callbacks.onPartial?.("mm-hmm");
    await delay(undefined, 50);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);

    // Nothing precedes the next segment's caption: no yield was queued.
    callbacks.onTranscript?.("next answer");
    callbacks.onFinal?.();
    await delay(undefined, 250);

    expect(await readEvent(reader, decoder)).toEqual({ type: "partial", text: "mm-hmm" });
    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "next answer",
    });
  });

  it("makes no early decision while the interviewer is not speaking", async () => {
    const { streamId } = await startBridge();
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);

    mocks.opened[0]!.callbacks.onPartial?.("I was saying something");
    await delay(undefined, 600);

    expect(mocks.decideBargeIn).not.toHaveBeenCalled();
  });

  it("makes no early decision when the Decisions key or consent gate is disabled", async () => {
    mocks.getDecisionsApiKey.mockReturnValue(null);
    const { streamId } = await startBridge();
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);

    mocks.opened[0]!.callbacks.onPartial?.("I was saying something");
    await delay(undefined, 600);

    expect(mocks.decideBargeIn).not.toHaveBeenCalled();
  });

  it("updates speaking state through PUT and rejects unknown or mismatched streams", async () => {
    const { streamId } = await startBridge();
    // Control messages never re-read the interview row either.
    mocks.context.mockClear();

    const unknown = await PUT(putRequest(crypto.randomUUID(), true), ctx);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({
      error: { code: "invitation_not_found" },
    });

    // Another invitation token must not control this bridge.
    const mismatched = await PUT(putRequest(streamId, true), ctxOtherToken);
    expect(mismatched.status).toBe(404);
    expect(mocks.context).not.toHaveBeenCalled();

    const invalid = await PUT(
      new Request(STREAM_URL, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ streamId, speaking: "yes" }),
      }),
      ctx,
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "invalid_input" } });

    // A soft control message: only the state changes, never PCM ordering.
    expect((await PUT(putRequest(streamId, false), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.opened[0]!.callbacks.onPartial?.("ignored while silent");
    await delay(undefined, 500);
    expect(mocks.decideBargeIn).not.toHaveBeenCalled();

    mocks.decideBargeIn.mockResolvedValueOnce({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 2,
    });
    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    mocks.opened[0]!.callbacks.onPartial?.("now I am taking the turn");
    await delay(undefined, 50);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);
    expect(mocks.decideBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "now I am taking the turn" }),
    );
  });

  it("ignores a delayed older sequence so a late true cannot overwrite a newer false", async () => {
    const { streamId } = await startBridge();

    expect((await PUT(putRequest(streamId, true, 1), ctx)).status).toBe(204);
    expect((await PUT(putRequest(streamId, false, 2), ctx)).status).toBe(204);
    // The client abandoned this request after its 2 s timeout; it only reaches
    // the server now, after sequence 2 has already stopped speaking.
    expect((await PUT(putRequest(streamId, true, 1), ctx)).status).toBe(204);

    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.opened[0]!.callbacks.onPartial?.("late interruption");
    await delay(undefined, 600);

    // agentSpeaking stayed false, so no early decision was scheduled.
    expect(mocks.decideBargeIn).not.toHaveBeenCalled();
  });

  it("applies a newer speaking sequence normally", async () => {
    const { streamId } = await startBridge();

    expect((await PUT(putRequest(streamId, true, 1), ctx)).status).toBe(204);
    expect((await PUT(putRequest(streamId, false, 2), ctx)).status).toBe(204);
    expect((await PUT(putRequest(streamId, true, 3), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.decideBargeIn.mockResolvedValueOnce({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 1,
    });

    mocks.opened[0]!.callbacks.onPartial?.("I am taking the turn");
    await delay(undefined, 50);

    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);
  });

  it("treats repeated and older sequences as no-ops without resetting barge decisions", async () => {
    const { streamId, reader, decoder } = await startBridge();
    expect((await PUT(putRequest(streamId, true, 5), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);

    let releaseDecision!: (value: unknown) => void;
    mocks.decideBargeIn.mockImplementationOnce(
      () => new Promise((resolve) => {
        releaseDecision = resolve;
      }),
    );
    mocks.opened[0]!.callbacks.onPartial?.("I am taking this turn");
    await delay(undefined, 10);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);

    // Both are <= the accepted sequence 5: ignored entirely, so the in-flight
    // decision's generation is not fenced and its yield still lands.
    expect((await PUT(putRequest(streamId, false, 4), ctx)).status).toBe(204);
    expect((await PUT(putRequest(streamId, true, 5), ctx)).status).toBe(204);
    releaseDecision({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 1,
    });
    await delay(undefined, 50);

    expect(await readEvent(reader, decoder)).toEqual({
      type: "partial",
      text: "I am taking this turn",
    });
    expect(await readEvent(reader, decoder)).toEqual({ type: "yield" });
  });

  it("keeps legacy behavior when a PUT omits the sequence", async () => {
    const { streamId } = await startBridge();

    expect((await PUT(putRequest(streamId, true), ctx)).status).toBe(204);
    expect((await POST(postRequest(streamId, BARGE_PCM), ctx)).status).toBe(200);
    mocks.decideBargeIn.mockResolvedValueOnce({
      yield: true,
      scores: { is_backchannel: 0.1, is_taking_turn: 0.9 },
      decidedAt: 1,
    });
    mocks.opened[0]!.callbacks.onPartial?.("legacy speaking");
    await delay(undefined, 50);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);

    expect((await PUT(putRequest(streamId, false), ctx)).status).toBe(204);
    mocks.opened[0]!.callbacks.onPartial?.("legacy silent");
    await delay(undefined, 600);
    expect(mocks.decideBargeIn).toHaveBeenCalledTimes(1);
  });
});
