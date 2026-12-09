import { describe, expect, it, vi } from "vitest";
import { CAPTION_TOPIC, LK_TRANSCRIPTION_TOPIC, TYPED_TURN_TOPIC } from "@/lib/utils/constants";
import type { ConversationEvent } from "../contract";
import { overlayModel } from "../projection";
import { initialConversationState, reduceConversation } from "../state";
import {
  REALTIME_ROOM_EVENT,
  RealtimeTurnCancelledError,
  RealtimeWorkerNotReadyError,
  createRealtimeAdapter,
  type RealtimeHistoryTurn,
  type RealtimeRoom,
  type RealtimeRoomEvent,
  type RealtimeRoomListener,
  type RealtimeTextStreamHandler,
  type RealtimeTextStreamInfo,
  type RealtimeTextStreamReader,
} from "./realtime";

/* ------------------------------- fake room -------------------------------- */

class FakeRoom implements RealtimeRoom {
  readonly publishDataMock = vi.fn(
    async (data: Uint8Array, options: { topic: string; reliable: boolean }) => {
      void data;
      void options;
      return undefined;
    },
  );
  readonly localParticipant = {
    identity: "candidate-1",
    setMicrophoneEnabled: vi.fn(async () => undefined),
    publishData: (data: Uint8Array, options: { topic: string; reliable: boolean }) =>
      this.publishDataMock(data, options),
  };
  readonly handlers = new Map<RealtimeRoomEvent, Set<RealtimeRoomListener>>();
  readonly textHandlers = new Map<string, RealtimeTextStreamHandler>();
  audioPlaybackBlocked = false;
  readonly startAudioMock = vi.fn(async () => {
    this.audioPlaybackBlocked = false;
  });
  /**
   * Optional port capability. Left undefined (the adapter then treats the room
   * as ready) unless a test sets it to simulate the worker joining or leaving.
   */
  workerPresent?: boolean;
  connected = false;
  listenersAtConnect = false;
  connectImpl = vi.fn(async () => {
    this.connected = true;
  });
  disconnectMock = vi.fn(async () => {
    this.connected = false;
  });

  async connect(): Promise<void> {
    this.listenersAtConnect =
      (this.handlers.get(REALTIME_ROOM_EVENT.dataReceived)?.size ?? 0) > 0 &&
      (this.handlers.get(REALTIME_ROOM_EVENT.transcriptionReceived)?.size ?? 0) > 0 &&
      this.textHandlers.has(LK_TRANSCRIPTION_TOPIC);
    await this.connectImpl();
  }

  disconnect(): Promise<void> {
    return this.disconnectMock();
  }

  startAudio(): Promise<void> {
    return this.startAudioMock();
  }

  registerTextStreamHandler(topic: string, handler: RealtimeTextStreamHandler): void {
    this.textHandlers.set(topic, handler);
  }

  unregisterTextStreamHandler(topic: string): void {
    this.textHandlers.delete(topic);
  }

  on(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(listener);
  }

  off(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void {
    this.handlers.get(event)?.delete(listener);
  }

  emit(event: RealtimeRoomEvent, ...args: unknown[]): void {
    for (const listener of [...(this.handlers.get(event) ?? [])]) {
      listener(...args);
    }
  }

  emitData(packet: Record<string, unknown>): void {
    this.emit(
      REALTIME_ROOM_EVENT.dataReceived,
      new TextEncoder().encode(JSON.stringify(packet)),
      { identity: "agent-1" },
      0,
      CAPTION_TOPIC,
    );
  }

  handlerCount(): number {
    let count = 0;
    for (const set of this.handlers.values()) count += set.size;
    return count;
  }
}

function textReader(
  chunks: string[],
  info: RealtimeTextStreamInfo = {},
): RealtimeTextStreamReader {
  return {
    info,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startInput() {
  return { candidateName: "Sam", greeting: "Hello Sam", asksReady: true };
}

function reduceAll(events: readonly ConversationEvent[]) {
  return events.reduce(reduceConversation, initialConversationState());
}

function eventTexts(events: ConversationEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === "opening" || event.type === "reply") return [event.text];
    if (event.type === "caption" || event.type === "turnCommitted") return [event.text];
    return [];
  });
}

/* --------------------------------- tests ---------------------------------- */

describe("createRealtimeAdapter opening", () => {
  it("attaches listeners before connecting and emits the worker's opening in order", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: "Sam",
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());

    expect(room.listenersAtConnect).toBe(true);
    expect(events).toEqual([
      { type: "status", status: "connecting" },
      { type: "status", status: "ready" },
    ]);

    // A partial interviewer frame is the opening still forming: it must not
    // become a truncated opening line.
    room.emitData({
      speaker: "agent",
      itemId: "a1",
      text: "Wel",
      isFinal: false,
      revision: 0,
    });
    expect(events.some((event) => event.type === "opening")).toBe(false);

    room.emitData({
      speaker: "agent",
      itemId: "a1",
      text: "Welcome to your interview.",
      isFinal: true,
      revision: 1,
    });

    const openingIndex = events.findIndex((event) => event.type === "opening");
    expect(openingIndex).toBeGreaterThan(1);
    expect(events[openingIndex]).toEqual({
      type: "opening",
      text: "Welcome to your interview.",
    });
    // The script greeting was not spoken as a second opening line.
    expect(events.filter((event) => event.type === "opening")).toHaveLength(1);
    expect(eventTexts(events)).not.toContain("Hello Sam");

    await adapter.dispose();
  });

  it("adds no opening line when the worker's first caption is empty", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    room.emitData({
      speaker: "agent",
      itemId: "a0",
      text: "",
      isFinal: true,
      revision: 0,
    });
    expect(events.some((event) => event.type === "opening")).toBe(false);

    // The worker later provides the real opening; that is the only line added.
    room.emitData({
      speaker: "agent",
      itemId: "a1",
      text: "Ready when you are.",
      isFinal: true,
      revision: 0,
    });
    expect(events.filter((event) => event.type === "opening")).toEqual([
      { type: "opening", text: "Ready when you are." },
    ]);

    await adapter.dispose();
  });

  it("reports worker silence instead of waiting forever", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      openingTimeoutMs: 10,
      finishTimeoutMs: 60_000,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    await wait(25);

    const error = events.find((event) => event.type === "error");
    expect(error).toMatchObject({
      type: "error",
      error: { code: "worker_silent", retryable: true },
    });
    expect(room.disconnectMock).toHaveBeenCalled();

    await adapter.dispose();
  });

  it("reports a refused or unreachable room instead of reconnecting", async () => {
    const room = new FakeRoom();
    room.connectImpl = vi.fn(async () => {
      throw new Error("token rejected");
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());

    expect(events).toEqual([
      { type: "status", status: "connecting" },
      {
        type: "error",
        error: {
          code: "room_connect_failed",
          message:
            "The live room could not be reached. Your room token may have been refused.",
          retryable: true,
        },
      },
    ]);
    expect(room.disconnectMock).not.toHaveBeenCalled();

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter caption mapping", () => {
  it("maps data packets, replies and retractions with stable item ids", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    room.emitData({
      speaker: "agent",
      itemId: "open",
      text: "Tell me about yourself.",
      isFinal: true,
      revision: 0,
    });
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "I build",
      isFinal: false,
      revision: 0,
    });
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "I build reliable systems.",
      isFinal: true,
      revision: 1,
    });
    room.emitData({
      speaker: "agent",
      itemId: "a2",
      text: "What was the hardest part",
      isFinal: false,
      revision: 0,
    });
    room.emitData({
      speaker: "agent",
      itemId: "a2",
      text: "What was the hardest part?",
      isFinal: true,
      revision: 1,
    });

    const captions = events.filter((event) => event.type === "caption");
    expect(captions).toEqual([
      { type: "caption", speaker: "candidate", text: "I build", itemId: "c1", final: false },
      {
        type: "caption",
        speaker: "candidate",
        text: "I build reliable systems.",
        itemId: "c1",
        final: true,
      },
      {
        type: "caption",
        speaker: "interviewer",
        text: "What was the hardest part",
        itemId: "a2",
        final: false,
      },
    ]);
    expect(events.filter((event) => event.type === "reply")).toEqual([
      { type: "reply", text: "What was the hardest part?", itemId: "a2" },
    ]);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      {
        type: "turnCommitted",
        text: "I build reliable systems.",
        source: "voice",
        id: "voice:c1",
      },
    ]);

    // Retraction: a partial draft exists, then a final with empty text clears
    // it. The adapter emits `retract`, never a blank caption or a fallback.
    room.emitData({
      speaker: "candidate",
      itemId: "c2",
      text: "Maybe I should",
      isFinal: false,
      revision: 0,
    });
    const beforeRetraction = events.length;
    room.emitData({
      speaker: "candidate",
      itemId: "c2",
      text: "",
      isFinal: true,
      revision: 1,
    });
    expect(events.slice(beforeRetraction)).toEqual([
      { type: "retract", speaker: "candidate", itemId: "c2" },
    ]);
    expect(
      events.some((event) => event.type === "caption" && event.itemId === "c2" && event.final),
    ).toBe(false);
    expect(events.some((event) => event.type === "turnCommitted" && event.text === "")).toBe(
      false,
    );

    // Later empty frames for the retracted item stay ignored.
    const afterRetraction = events.length;
    room.emitData({
      speaker: "candidate",
      itemId: "c2",
      text: "",
      isFinal: true,
      revision: 2,
    });
    expect(events).toHaveLength(afterRetraction);

    // A delayed partial from before the retraction carries an older revision
    // and must not revive the line or erase the tombstone.
    room.emitData({
      speaker: "candidate",
      itemId: "c2",
      text: "Maybe I should",
      isFinal: false,
      revision: 0,
    });
    expect(events).toHaveLength(afterRetraction);

    // The provider reusing the id with non-empty text is a fresh line.
    room.emitData({
      speaker: "candidate",
      itemId: "c2",
      text: "Actually, let me finish that thought.",
      isFinal: true,
      revision: 3,
    });
    expect(events.slice(afterRetraction)).toEqual([
      {
        type: "caption",
        speaker: "candidate",
        text: "Actually, let me finish that thought.",
        itemId: "c2",
        final: true,
      },
      {
        type: "turnCommitted",
        text: "Actually, let me finish that thought.",
        source: "voice",
        id: "voice:c2",
      },
    ]);

    await adapter.dispose();
  });

  it("drops a replayed item but keeps the same words from a distinct item", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const final = {
      speaker: "candidate",
      itemId: "c1",
      text: "Yes",
      isFinal: true,
      revision: 0,
    };
    room.emitData(final);
    const afterFirst = events.length;
    // Replay of the same item: dropped.
    room.emitData(final);
    expect(events).toHaveLength(afterFirst);

    // A genuine second answer with the same words has a different item id.
    room.emitData({ ...final, itemId: "c2", revision: 0 });
    const turns = events.filter((event) => event.type === "turnCommitted");
    expect(turns).toEqual([
      { type: "turnCommitted", text: "Yes", source: "voice", id: "voice:c1" },
      { type: "turnCommitted", text: "Yes", source: "voice", id: "voice:c2" },
    ]);

    await adapter.dispose();
  });

  it("accepts a shorter partial when its revision is strictly newer", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "I led a team of five",
      isFinal: false,
      revision: 0,
    });
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "I led a team",
      isFinal: false,
      revision: 1,
    });
    // The provider corrected itself in place: a newer revision may be shorter.
    expect(events.filter((event) => event.type === "caption")).toEqual([
      { type: "caption", speaker: "candidate", text: "I led a team of five", itemId: "c1", final: false },
      { type: "caption", speaker: "candidate", text: "I led a team", itemId: "c1", final: false },
    ]);

    // Without a newer revision a shorter partial is still a regression.
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "I led",
      isFinal: false,
      revision: 1,
    });
    expect(events.filter((event) => event.type === "caption")).toHaveLength(2);

    await adapter.dispose();
  });

  it("uses the native transcription stream as a final fallback without doubling data captions", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const handler = room.textHandlers.get(LK_TRANSCRIPTION_TOPIC);
    expect(handler).toBeDefined();
    await handler!(
      textReader(["Hi ", "there"], {
        id: "stream-1",
        attributes: { "lk.transcription_final": "true" },
      }),
      { identity: "candidate-1" },
    );

    expect(events.filter((event) => event.type === "caption")).toEqual([
      {
        type: "caption",
        speaker: "candidate",
        text: "Hi there",
        itemId: "native:stream-1",
        final: true,
      },
    ]);

    // The same turn later arrives on the authoritative data channel. It is an
    // echo, not a second answer.
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "Hi there",
      isFinal: true,
      revision: 0,
    });
    expect(events.filter((event) => event.type === "caption")).toHaveLength(1);
    expect(events.filter((event) => event.type === "turnCommitted")).toHaveLength(1);

    await adapter.dispose();
  });

  it("does not apply the composed half-duplex gate to the microphone", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());

    // The interviewer is speaking, which the composed room would gate.
    room.emit(REALTIME_ROOM_EVENT.activeSpeakersChanged, [{ identity: "agent-1" }]);
    await adapter.setMic(true);

    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);

    await adapter.dispose();
  });

  it("rejects when the microphone cannot be enabled so the surface keeps it off", async () => {
    const room = new FakeRoom();
    room.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
      new Error("NotAllowedError"),
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    await expect(adapter.setMic(true)).rejects.toThrow(
      "Microphone unavailable - you can listen to the interviewer.",
    );
    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "mic_unavailable", retryable: true },
    });

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter history hydration", () => {
  it("renders persisted turns oldest first with the shared labels and opening", async () => {
    const room = new FakeRoom();
    const loadHistory = vi.fn(
      async (): Promise<readonly RealtimeHistoryTurn[]> => [
        { speaker: "interviewer", text: "Welcome back.", itemId: "open" },
        { speaker: "candidate", text: "Thanks.", itemId: "c1" },
        { speaker: "interviewer", text: "Why this role?", itemId: "a2" },
      ],
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());

    expect(events).toEqual([
      { type: "status", status: "connecting" },
      {
        type: "caption",
        speaker: "interviewer",
        text: "Welcome back.",
        itemId: "open",
        final: true,
      },
      { type: "caption", speaker: "candidate", text: "Thanks.", itemId: "c1", final: true },
      { type: "turnCommitted", text: "Thanks.", source: "voice", id: "voice:c1" },
      {
        type: "caption",
        speaker: "interviewer",
        text: "Why this role?",
        itemId: "a2",
        final: true,
      },
      { type: "status", status: "ready" },
    ]);
    expect(loadHistory).toHaveBeenCalledTimes(1);

    const projected = overlayModel(reduceAll(events).lines).lines;
    expect(projected.map((line) => line.speaker)).toEqual([
      "AI Interviewer",
      "You",
      "AI Interviewer",
    ]);
    expect(projected.map((line) => line.text)).toEqual([
      "Welcome back.",
      "Thanks.",
      "Why this role?",
    ]);

    await adapter.dispose();
  });

  it("drops a live caption that repeats a hydrated item id", async () => {
    const room = new FakeRoom();
    const loadHistory = vi.fn(
      async (): Promise<readonly RealtimeHistoryTurn[]> => [
        { speaker: "interviewer", text: "Welcome back.", itemId: "open" },
        { speaker: "candidate", text: "My earlier answer.", itemId: "c1" },
      ],
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    const hydrated = events.length;

    room.emitData({
      speaker: "agent",
      itemId: "open",
      text: "Welcome back.",
      isFinal: true,
      revision: 0,
    });
    room.emitData({
      speaker: "candidate",
      itemId: "c1",
      text: "My earlier answer.",
      isFinal: true,
      revision: 0,
    });
    expect(events).toHaveLength(hydrated);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      { type: "turnCommitted", text: "My earlier answer.", source: "voice", id: "voice:c1" },
    ]);

    // A genuinely new interviewer line still arrives, and the hydrated opening
    // already claimed opening detection, so this one is a reply.
    room.emitData({
      speaker: "agent",
      itemId: "a2",
      text: "Next question?",
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(hydrated)).toEqual([
      { type: "reply", text: "Next question?", itemId: "a2" },
    ]);

    await adapter.dispose();
  });

  it("holds live frames until the persisted history has been reduced", async () => {
    const room = new FakeRoom();
    let releaseHistory: (turns: readonly RealtimeHistoryTurn[]) => void = () => {
      throw new Error("history was not pending");
    };
    const loadHistory = vi.fn(
      () =>
        new Promise<readonly RealtimeHistoryTurn[]>((resolve) => {
          releaseHistory = resolve;
        }),
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    const starting = adapter.start(startInput());
    await wait(0);
    // The room is connected while the loader is still pending: a live line now
    // must not be reduced ahead of the older persisted turns.
    room.emitData({
      speaker: "agent",
      itemId: "a2",
      text: "A new question.",
      isFinal: true,
      revision: 0,
    });
    releaseHistory([
      { speaker: "interviewer", text: "Welcome back.", itemId: "open" },
      { speaker: "candidate", text: "Earlier answer.", itemId: "c1" },
    ]);
    await starting;

    expect(events).toEqual([
      { type: "status", status: "connecting" },
      {
        type: "caption",
        speaker: "interviewer",
        text: "Welcome back.",
        itemId: "open",
        final: true,
      },
      {
        type: "caption",
        speaker: "candidate",
        text: "Earlier answer.",
        itemId: "c1",
        final: true,
      },
      {
        type: "turnCommitted",
        text: "Earlier answer.",
        source: "voice",
        id: "voice:c1",
      },
      { type: "status", status: "ready" },
      { type: "reply", text: "A new question.", itemId: "a2" },
    ]);

    await adapter.dispose();
  });

  it("starts a working conversation when the history loader rejects", async () => {
    const room = new FakeRoom();
    const loadHistory = vi.fn(async (): Promise<readonly RealtimeHistoryTurn[]> => {
      throw new Error("history unavailable");
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());

    expect(events).toEqual([
      { type: "status", status: "connecting" },
      { type: "status", status: "ready" },
    ]);
    expect(events.some((event) => event.type === "error")).toBe(false);

    room.emitData({
      speaker: "agent",
      itemId: "open",
      text: "Welcome.",
      isFinal: true,
      revision: 0,
    });
    expect(events[events.length - 1]).toEqual({ type: "opening", text: "Welcome." });

    // A failed load is not retried by the adapter; later live traffic leaves it
    // at the single attempt `start` made.
    await adapter.commitTurn("A typed answer", "typed");
    expect(loadHistory).toHaveBeenCalledTimes(1);

    await adapter.dispose();
  });

  it("keeps today's live-first behaviour without a history loader", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());
    expect(events).toEqual([
      { type: "status", status: "connecting" },
      { type: "status", status: "ready" },
    ]);

    room.emitData({
      speaker: "agent",
      itemId: "open",
      text: "Welcome.",
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(2)).toEqual([{ type: "opening", text: "Welcome." }]);

    await adapter.dispose();
  });

  it("restores a legacy candidate answer as a committed turn without resubmitting", async () => {
    const room = new FakeRoom();
    const loadHistory = vi.fn(
      async (): Promise<readonly RealtimeHistoryTurn[]> => [
        { speaker: "interviewer", text: "Welcome back." },
        { speaker: "candidate", text: "My earlier answer." },
      ],
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());

    expect(events).toEqual([
      { type: "status", status: "connecting" },
      { type: "caption", speaker: "interviewer", text: "Welcome back.", final: true },
      { type: "caption", speaker: "candidate", text: "My earlier answer.", final: true },
      { type: "turnCommitted", text: "My earlier answer.", source: "voice" },
      { type: "status", status: "ready" },
    ]);
    // The saved answer is restored into the transcript, not sent again.
    const projected = overlayModel(reduceAll(events).lines).lines;
    expect(projected.map((line) => line.text)).toEqual([
      "Welcome back.",
      "My earlier answer.",
    ]);
    expect(room.publishDataMock).not.toHaveBeenCalled();

    await adapter.dispose();
  });

  it("suppresses a live replay of a legacy persisted turn and keeps a distinct repeat", async () => {
    const room = new FakeRoom();
    const loadHistory = vi.fn(
      async (): Promise<readonly RealtimeHistoryTurn[]> => [
        { speaker: "interviewer", text: "Welcome back." },
        { speaker: "candidate", text: "Yes" },
      ],
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      loadHistory,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    const hydrated = events.length;

    // A legacy row has no id, so the replay is matched once by speaker and
    // text instead of being rendered as a second saved answer.
    room.emitData({
      speaker: "candidate",
      itemId: "c9",
      text: "Yes",
      isFinal: true,
      revision: 0,
    });
    expect(events).toHaveLength(hydrated);

    // The same words from a distinct item are a genuine new answer.
    room.emitData({
      speaker: "candidate",
      itemId: "c10",
      text: "Yes",
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(hydrated)).toEqual([
      { type: "caption", speaker: "candidate", text: "Yes", itemId: "c10", final: true },
      { type: "turnCommitted", text: "Yes", source: "voice", id: "voice:c10" },
    ]);

    // The legacy interviewer row is matched the same way.
    const afterRepeat = events.length;
    room.emitData({
      speaker: "agent",
      itemId: "a9",
      text: "Welcome back.",
      isFinal: true,
      revision: 0,
    });
    expect(events).toHaveLength(afterRepeat);

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter typed turns", () => {
  it("publishes each sequential typed answer, even when the words repeat, and treats voice as worker-owned", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    await adapter.commitTurn("  My typed answer  ", "typed");
    // A later answer that repeats the same words is a new turn, not a replay of
    // the first submission (another "Yes" to a different question).
    await adapter.commitTurn("My typed answer", "typed");
    await adapter.commitTurn("A spoken answer", "voice");

    expect(room.publishDataMock).toHaveBeenCalledTimes(2);
    const [data, options] = room.publishDataMock.mock.calls[0]!;
    expect(options).toEqual({ topic: TYPED_TURN_TOPIC, reliable: true });
    const packet = JSON.parse(new TextDecoder().decode(data)) as { text: string };
    expect(packet).toEqual({ text: "My typed answer" });

    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      {
        type: "turnCommitted",
        text: "My typed answer",
        source: "typed",
        id: "typed-1",
      },
      {
        type: "turnCommitted",
        text: "My typed answer",
        source: "typed",
        id: "typed-2",
      },
    ]);

    await adapter.dispose();
  });

  it("coalesces only the same typed answer while it is in flight", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const first = adapter.commitTurn("Yes", "typed");
    const second = adapter.commitTurn("Yes", "typed");
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([first, second]);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      { type: "turnCommitted", text: "Yes", source: "typed", id: "typed-1" },
    ]);

    // Once publication settled, the same words are a fresh answer.
    await adapter.commitTurn("Yes", "typed");
    expect(room.publishDataMock).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "turnCommitted")).toHaveLength(2);

    await adapter.dispose();
  });

  it("treats the worker's typed caption as the confirmation of the typed answer", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    await adapter.commitTurn("Yes", "typed");
    const afterTyped = events.length;

    // The planner re-publishes the typed answer as a final candidate caption.
    // It confirms the typed commit; it is not a second voice answer.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-typed-1",
      text: "Yes",
      isFinal: true,
      revision: 0,
    });
    expect(events).toHaveLength(afterTyped);

    // A spoken final always has a different id and stays a separate answer.
    room.emitData({
      speaker: "candidate",
      itemId: "c3",
      text: "Yes",
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(afterTyped)).toEqual([
      { type: "caption", speaker: "candidate", text: "Yes", itemId: "c3", final: true },
      { type: "turnCommitted", text: "Yes", source: "voice", id: "voice:c3" },
    ]);

    await adapter.dispose();
  });

  it("trims and bounds a typed answer to the worker's 2000-char limit", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());

    await adapter.commitTurn("  " + "x".repeat(2500) + "  ", "typed");

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    const packet = JSON.parse(new TextDecoder().decode(data)) as { text: string };
    expect(packet.text).toBe("x".repeat(2000));

    await adapter.dispose();
  });

  it("reports a failed publication as retryable and allows the retry", async () => {
    const room = new FakeRoom();
    room.publishDataMock.mockRejectedValueOnce(new Error("Data channel closed."));
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    await expect(adapter.commitTurn("Retry me", "typed")).rejects.toThrow(
      "Data channel closed.",
    );
    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "typed_turn_failed", message: "Data channel closed.", retryable: true },
    });
    expect(events.some((event) => event.type === "turnCommitted")).toBe(false);

    await adapter.commitTurn("Retry me", "typed");
    expect(room.publishDataMock).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      { type: "turnCommitted", text: "Retry me", source: "typed", id: "typed-2" },
    ]);

    await adapter.dispose();
  });

  it("matches the worker's truncated confirmation for a long typed answer", async () => {
    const room = new FakeRoom();
    // No presence capability: the port cannot observe participants, so the
    // adapter must keep its always-ready behaviour rather than refuse.
    expect(room.workerPresent).toBeUndefined();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    // The planner accepts 2000 characters, but the worker publishes only the
    // first 1000 of any caption (`scripts/livekit-agent.mjs`), so a long
    // answer's confirmation is a prefix of the submitted text.
    const answer = "a".repeat(1_400);
    const truncated = answer.slice(0, 1_000);
    await adapter.commitTurn(answer, "typed");
    const afterTyped = events.length;

    room.emitData({
      speaker: "candidate",
      itemId: "candidate-typed-1",
      text: truncated,
      isFinal: true,
      revision: 0,
    });
    // Consumed as this turn's confirmation, not appended as a second answer.
    expect(events).toHaveLength(afterTyped);

    // A spoken answer whose words match the typed text is still separate: it
    // carries the worker's own id, never the typed prefix.
    room.emitData({
      speaker: "candidate",
      itemId: "c9",
      text: truncated,
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(afterTyped)).toEqual([
      { type: "caption", speaker: "candidate", text: truncated, itemId: "c9", final: true },
      { type: "turnCommitted", text: truncated, source: "voice", id: "voice:c9" },
    ]);

    await adapter.dispose();
  });

  it("consumes a typed echo truncated on the space before its last word", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    // The worker keys the echo on the raw first 1000 characters, so this key
    // ends in the space before "b". Trimming the echo before slicing would key
    // it without that space and append the confirmation as a second answer.
    const answer = `${"a".repeat(999)} b`;
    const echo = answer.slice(0, 1_000);
    expect(echo.endsWith(" ")).toBe(true);
    await adapter.commitTurn(answer, "typed");
    const afterTyped = events.length;

    room.emitData({
      speaker: "candidate",
      itemId: "candidate-typed-1",
      text: echo,
      isFinal: true,
      revision: 0,
    });
    expect(events).toHaveLength(afterTyped);

    // A genuine spoken answer with the same words is still a separate turn.
    room.emitData({
      speaker: "candidate",
      itemId: "c9",
      text: answer,
      isFinal: true,
      revision: 0,
    });
    expect(events.slice(afterTyped)).toEqual([
      { type: "caption", speaker: "candidate", text: answer, itemId: "c9", final: true },
      { type: "turnCommitted", text: answer, source: "voice", id: "voice:c9" },
    ]);

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter worker readiness", () => {
  it("refuses an unsent typed answer while the worker is absent and sends it after the join", async () => {
    const room = new FakeRoom();
    room.workerPresent = false;
    const adapter = createRealtimeAdapter({
      kind: "planner",
      candidateName: "Sam",
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const error = await adapter
      .commitTurn("Draft stays", "typed")
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RealtimeWorkerNotReadyError);
    expect(error).toMatchObject({ code: "worker_not_ready", retryable: true });
    expect((error as Error).message).toContain("stays in the box");
    // Nothing reached the room and no turn was reported committed, so the
    // surface keeps the draft instead of clearing it for a lost answer.
    expect(room.publishDataMock).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "turnCommitted")).toBe(false);
    // The rejection is the report; no separate transport error is emitted.
    expect(events.some((event) => event.type === "error")).toBe(false);

    // Once the worker joins, the same draft commits on the normal path.
    room.workerPresent = true;
    await adapter.commitTurn("Draft stays", "typed");
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      { type: "turnCommitted", text: "Draft stays", source: "typed", id: "typed-1" },
    ]);

    await adapter.dispose();
  });

  it("re-checks presence after waiting for a superseded caption's discard", async () => {
    const room = new FakeRoom();
    room.workerPresent = true;
    let releaseDiscard: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseDiscard = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "planner",
      candidateName: "Sam",
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const discard = adapter.discardSpoken("c1");
    const typed = adapter.commitTurn("Sent after the discard", "typed");
    // The worker leaves while the discard publication is still in flight, so
    // only the re-check just before publishing can catch it.
    room.workerPresent = false;
    releaseDiscard();
    await discard;

    await expect(typed).rejects.toBeInstanceOf(RealtimeWorkerNotReadyError);
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.type === "turnCommitted")).toBe(false);

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter finish", () => {
  it("disconnects an interviewer as soon as the caller's save is confirmed", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      // The pre-fix adapter waited this long for a `done` packet that only the
      // planner worker publishes. A short budget keeps the regression test
      // fast while still proving finish() does not take the planner path.
      finishTimeoutMs: 200,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const closing = "Thank you for your time. That concludes the interview.";
    const finished = adapter.finish(closing);
    const settledWithoutDonePacket = await Promise.race([
      finished.then(() => true),
      wait(50).then(() => false),
    ]);

    // Regression: the interviewer must not wait for the planner-only `done`.
    expect(settledWithoutDonePacket).toBe(true);
    await finished;

    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(events.some((event) => event.type === "status" && event.status === "finishing")).toBe(
      true,
    );
    // The browser never speaks the closing: it is not in any emitted line.
    expect(eventTexts(events)).not.toContain(closing);
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);
    expect(
      events.some(
        (event) =>
          event.type === "error" && event.error.code === "worker_done_timeout",
      ),
    ).toBe(false);

    // A repeated finish after done is a no-op.
    await adapter.finish(closing);
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);

    await adapter.dispose();
  });

  it("keeps a planner connected until the worker's done packet arrives", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "planner",
      candidateName: null,
      room,
      finishTimeoutMs: 200,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const finished = adapter.finish("Thank you for your time.");
    const settledWithoutDonePacket = await Promise.race([
      finished.then(() => true),
      wait(50).then(() => false),
    ]);

    expect(settledWithoutDonePacket).toBe(false);
    room.emitData({ done: true });
    await finished;

    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);

    await adapter.dispose();
  });

  it("emits a retryable error instead of hanging when a planner's done never arrives", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "planner",
      candidateName: null,
      room,
      finishTimeoutMs: 10,
      openingTimeoutMs: 60_000,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    const startedAt = Date.now();
    await adapter.finish("Thank you for your time.");
    expect(Date.now() - startedAt).toBeLessThan(500);

    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "worker_done_timeout", retryable: true },
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
    expect(room.disconnectMock).toHaveBeenCalled();

    await adapter.dispose();
  });

  it("reports an unexpected disconnect as a retryable error", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    room.emit(REALTIME_ROOM_EVENT.disconnected);

    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "room_disconnected", retryable: true },
    });
    // No reconnect attempt is made by the adapter.
    expect(room.connectImpl).toHaveBeenCalledTimes(1);

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter capture lifecycle", () => {
  it("stopCapture only disables the microphone", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    await adapter.stopCapture();

    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(
      false,
    );
    // The worker owns voice persistence; completion must not post a turn.
    expect(room.publishDataMock).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "turnCommitted")).toBe(false);
    expect(room.disconnectMock).not.toHaveBeenCalled();

    await adapter.dispose();
  });

  it("publishes a discard packet naming the buffered spoken answer", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    await adapter.setMic(true);

    // The worker published this partial for the answer the candidate is still
    // speaking; a typed answer is about to replace it.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });

    room.localParticipant.setMicrophoneEnabled.mockClear();
    room.publishDataMock.mockClear();
    events.length = 0;

    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data, options] = room.publishDataMock.mock.calls[0]!;
    expect(options).toEqual({ topic: TYPED_TURN_TOPIC, reliable: true });
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });
    // The browser asks the worker to drop; it never commits voice itself and
    // never stops capture.
    expect(events).toEqual([]);
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(room.disconnectMock).not.toHaveBeenCalled();
    expect(room.connected).toBe(true);

    await adapter.dispose();
  });

  it("names the spoken draft, not the worker's typed echo, when a discard follows a typed commit", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    // The candidate is still speaking: this draft is what a typed answer
    // replaces, so it is the caption a discard must name.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });
    await adapter.commitTurn("Typed answer", "typed");
    // The worker confirms the typed answer with its own caption id. That frame
    // is suppressed, and its id must not become the discard target.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-typed-1",
      text: "Typed answer",
      isFinal: true,
      revision: 0,
    });

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });
    // The typed echo was not rendered as a second answer either.
    expect(
      events.some(
        (event) =>
          event.type === "caption" && event.itemId === "candidate-typed-1",
      ),
    ).toBe(false);

    await adapter.dispose();
  });

  it("sends no discard id after the worker retracts the recorded caption", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });
    // The worker abandons the draft it streamed: the line is removed, so there
    // is no buffered utterance left for a later discard to name.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "",
      isFinal: true,
      revision: 1,
    });

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
    });

    await adapter.dispose();
  });

  it("publishes a discard without an id when no candidate caption was seen", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    room.publishDataMock.mockClear();

    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
    });

    await adapter.dispose();
  });

  it("reports capture resumed when the microphone is on and the room stays connected", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    // `resumed` promises that speech captured after the discard reaches the
    // provider, so this test must actually start capture first. A connected
    // room alone is not capture: the adapter starts muted.
    await adapter.setMic(true);
    room.publishDataMock.mockClear();

    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: true });

    // The packet reached a live room with the microphone publishing, so speech
    // that follows is capturable.
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(room.connected).toBe(true);
    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(
      true,
    );

    await adapter.dispose();
  });

  it("publishes the discard but reports capture not resumed when the microphone is off", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    // Nothing enabled capture: the adapter starts muted and this test never
    // turns the microphone on. The room stays connected, so `resumed` must
    // still be false because speech captured now would not reach the worker.
    room.publishDataMock.mockClear();

    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: false });

    // Dropping the utterance is independent of capture: the worker still
    // receives the packet, only the resume report changes.
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(room.connected).toBe(true);
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();

    await adapter.dispose();
  });

  it("reports capture not resumed once the microphone is muted or capture stopped", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());

    // `setMic(false)` really disables the published track, so a discard after
    // a mute must not claim the next words are capturable.
    await adapter.setMic(true);
    await adapter.setMic(false);
    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: false });

    // `stopCapture` is the other path that releases the microphone.
    await adapter.setMic(true);
    await adapter.stopCapture();
    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: false });

    await adapter.dispose();
  });

  it("names the utterance the hook supplies over the adapter's own latest caption", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    // The adapter's own fallback would name this newer caption, but the hook
    // knows the candidate is still looking at the earlier line, so its id wins.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-9",
      text: "A newer held line",
      isFinal: false,
      revision: 0,
    });
    room.publishDataMock.mockClear();

    await adapter.discardSpoken("candidate-7");

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });

    await adapter.dispose();
  });

  it("falls back to the adapter's latest caption for an absent or blank id", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-9",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();
    let [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-9",
    });

    // A blank argument names no utterance, so it is treated as absent rather
    // than published as an empty id.
    room.publishDataMock.mockClear();
    await adapter.discardSpoken("   ");
    [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-9",
    });

    await adapter.dispose();
  });

  it("reports capture not resumed when the room disconnects while the discard publishes", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    room.publishDataMock.mockClear();

    const discard = adapter.discardSpoken();
    // The publication is in flight when the room drops. It still settles, but
    // later speech cannot reach the provider.
    room.emit(REALTIME_ROOM_EVENT.disconnected);
    release();

    await expect(discard).resolves.toEqual({ resumed: false });
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a typed answer waiting on the discard when the room disconnects", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    // A buffered draft the typed answer is about to replace, so the typed
    // commit must wait behind the discard publication.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });
    room.publishDataMock.mockClear();

    const discard = adapter.discardSpoken();
    const typed = adapter.commitTurn("Typed answer", "typed");
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);

    room.emit(REALTIME_ROOM_EVENT.disconnected);
    release();

    // The typed packet never reached the dead room, and the caller can tell
    // this apart from a successful commit so it keeps the candidate's text.
    const [discardOutcome, typedOutcome] = await Promise.allSettled([
      discard,
      typed,
    ]);
    expect(typedOutcome.status).toBe("rejected");
    if (typedOutcome.status === "rejected") {
      expect(typedOutcome.reason).toBeInstanceOf(RealtimeTurnCancelledError);
      expect((typedOutcome.reason as RealtimeTurnCancelledError).code).toBe(
        "turn_cancelled",
      );
    }
    expect(discardOutcome).toEqual({
      status: "fulfilled",
      value: { resumed: false },
    });
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([]);
    // The cancellation is not reported as a publication failure; the room's
    // own disconnect error already told the candidate what happened.
    expect(
      events.some(
        (event) =>
          event.type === "error" && event.error.code === "typed_turn_failed",
      ),
    ).toBe(false);
  });

  it("rejects a typed answer with cancellation once the room is gone", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    room.emit(REALTIME_ROOM_EVENT.disconnected);
    room.publishDataMock.mockClear();

    await expect(adapter.commitTurn("Typed answer", "typed")).rejects.toBeInstanceOf(
      RealtimeTurnCancelledError,
    );

    expect(room.publishDataMock).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([]);
  });

  it("orders the typed answer behind the discard that supersedes speech", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });
    room.publishDataMock.mockClear();
    const discard = adapter.discardSpoken();
    const typed = adapter.commitTurn("Typed answer", "typed");
    // The typed packet must not overtake the discard; otherwise the worker
    // could still persist the spoken final as a second answer.
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);

    release();
    await Promise.all([discard, typed]);

    expect(room.publishDataMock).toHaveBeenCalledTimes(2);
    const [discardData] = room.publishDataMock.mock.calls[0]!;
    const [typedData] = room.publishDataMock.mock.calls[1]!;
    expect(JSON.parse(new TextDecoder().decode(discardData))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });
    expect(JSON.parse(new TextDecoder().decode(typedData))).toEqual({
      text: "Typed answer",
    });
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([
      { type: "turnCommitted", text: "Typed answer", source: "typed", id: "typed-1" },
    ]);

    await adapter.dispose();
  });

  it("does not publish a typed answer when the discard it awaited outlives dispose", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.publishDataMock.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an ans",
      isFinal: false,
      revision: 0,
    });
    room.publishDataMock.mockClear();

    const discard = adapter.discardSpoken();
    const typed = adapter.commitTurn("Typed answer", "typed");
    // The discard publication is held open, so the commit is waiting on it.
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);

    await adapter.dispose();
    release();
    const [discardOutcome, typedOutcome] = await Promise.allSettled([
      discard,
      typed,
    ]);

    // The adapter died while the commit was waiting: the typed packet must not
    // reach the worker, no commit may be reported, and the caller must learn
    // the turn was cancelled so it can restore the draft it cleared.
    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event.type === "turnCommitted")).toEqual([]);
    expect(typedOutcome.status).toBe("rejected");
    if (typedOutcome.status === "rejected") {
      expect(typedOutcome.reason).toBeInstanceOf(RealtimeTurnCancelledError);
      expect((typedOutcome.reason as RealtimeTurnCancelledError).info).toEqual({
        code: "turn_cancelled",
        message:
          "Your answer was not sent because the interview connection closed.",
        retryable: false,
      });
    }
    // The discard also reports that capture did not resume.
    expect(discardOutcome).toEqual({ status: "fulfilled", value: { resumed: false } });
  });

  it("keeps both operations safe after dispose", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    await adapter.dispose();

    room.localParticipant.setMicrophoneEnabled.mockClear();
    room.publishDataMock.mockClear();
    const disconnects = room.disconnectMock.mock.calls.length;

    await expect(adapter.stopCapture()).resolves.toBeUndefined();
    // No room remains, so later speech cannot reach the provider; the discard
    // must not claim capture resumed.
    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: false });

    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(room.publishDataMock).not.toHaveBeenCalled();
    expect(room.disconnectMock).toHaveBeenCalledTimes(disconnects);
  });

  it("reports capture not resumed for a discard on a disposed adapter", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    await adapter.dispose();
    room.localParticipant.setMicrophoneEnabled.mockClear();
    room.publishDataMock.mockClear();

    await expect(adapter.discardSpoken()).resolves.toEqual({ resumed: false });

    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(room.publishDataMock).not.toHaveBeenCalled();
  });
});

describe("createRealtimeAdapter discard targets", () => {
  it("never names a native fallback caption the worker did not issue", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());

    // The worker's data channel never spoke for the candidate, so the only
    // visible candidate line came from LiveKit's native transcription fallback.
    await room.textHandlers.get(LK_TRANSCRIPTION_TOPIC)!(
      textReader(["Half an ans"], { id: "stream-1" }),
      { identity: "candidate-1" },
    );
    expect(events.filter((event) => event.type === "caption")).toEqual([
      {
        type: "caption",
        speaker: "candidate",
        text: "Half an ans",
        itemId: "native:stream-1",
        final: true,
      },
    ]);

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();
    // The adapter keeps no record of a native line, so the packet carries no id
    // and the worker applies its own last-caption fallback to drop the answer.
    expect(
      JSON.parse(
        new TextDecoder().decode(room.publishDataMock.mock.calls[0]![0]),
      ),
    ).toEqual({ type: "discard-spoken" });

    // The hook can hand back the id of the line it displayed. That id is this
    // adapter's synthetic one, so it must not be published either: the worker
    // would match no buffered utterance and would skip its fallback, letting
    // the replaced answer persist beside the typed one.
    room.publishDataMock.mockClear();
    await adapter.discardSpoken("native:stream-1");
    expect(
      JSON.parse(
        new TextDecoder().decode(room.publishDataMock.mock.calls[0]![0]),
      ),
    ).toEqual({ type: "discard-spoken" });
    for (const [data] of room.publishDataMock.mock.calls) {
      expect(new TextDecoder().decode(data)).not.toContain("native:");
    }

    await adapter.dispose();
  });

  it("keeps publishing the hook's worker-issued id when the visible line is native", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    await room.textHandlers.get(LK_TRANSCRIPTION_TOPIC)!(
      textReader(["Half an ans"], { id: "stream-1" }),
      { identity: "candidate-1" },
    );

    room.publishDataMock.mockClear();
    // The hook names an utterance the worker issued, so its id is published
    // even though the last visible line was the native fallback.
    await adapter.discardSpoken("candidate-7");

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });

    await adapter.dispose();
  });

  it("sends the worker's own caption id once its data channel speaks for the candidate", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    await adapter.start(startInput());
    // A native fallback line is visible first; it is never a discard target.
    await room.textHandlers.get(LK_TRANSCRIPTION_TOPIC)!(
      textReader(["Half an ans"], { id: "stream-1" }),
      { identity: "candidate-1" },
    );
    // The worker's own caption stream then speaks for the same candidate. Its
    // ids are the ones the worker keys and can drop.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-7",
      text: "Half an answe",
      isFinal: false,
      revision: 1,
    });

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
      itemId: "candidate-7",
    });

    await adapter.dispose();
  });

  it("never names the worker's typed echo after a native-only line", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));
    await adapter.start(startInput());
    await room.textHandlers.get(LK_TRANSCRIPTION_TOPIC)!(
      textReader(["Half an ans"], { id: "stream-1" }),
      { identity: "candidate-1" },
    );
    await adapter.commitTurn("Typed answer", "typed");
    // The worker confirms the typed answer with its own caption id. That is the
    // typed commit, not a spoken utterance a later discard may name.
    room.emitData({
      speaker: "candidate",
      itemId: "candidate-typed-1",
      text: "Typed answer",
      isFinal: true,
      revision: 0,
    });
    expect(
      events.some(
        (event) =>
          event.type === "caption" && event.itemId === "candidate-typed-1",
      ),
    ).toBe(false);

    room.publishDataMock.mockClear();
    await adapter.discardSpoken();

    expect(room.publishDataMock).toHaveBeenCalledTimes(1);
    const [data] = room.publishDataMock.mock.calls[0]!;
    expect(JSON.parse(new TextDecoder().decode(data))).toEqual({
      type: "discard-spoken",
    });

    await adapter.dispose();
  });
});

describe("createRealtimeAdapter dispose", () => {
  it("removes every listener and is idempotent", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const listener = vi.fn();
    adapter.subscribe(listener);
    await adapter.start(startInput());
    expect(room.handlerCount()).toBeGreaterThan(0);
    expect(room.textHandlers.has(LK_TRANSCRIPTION_TOPIC)).toBe(true);
    const callsBeforeDispose = listener.mock.calls.length;

    await adapter.dispose();
    expect(room.handlerCount()).toBe(0);
    expect(room.textHandlers.has(LK_TRANSCRIPTION_TOPIC)).toBe(false);
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);

    await adapter.dispose();
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);

    room.emitData({
      speaker: "agent",
      itemId: "late",
      text: "Late",
      isFinal: true,
      revision: 0,
    });
    expect(listener).toHaveBeenCalledTimes(callsBeforeDispose);
  });
});

describe("createRealtimeAdapter startup recovery", () => {
  it("disconnects when disposed while the room connection is still settling", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.connectImpl.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            room.connected = true;
            resolve();
          };
        }),
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });

    const starting = adapter.start(startInput());
    // dispose() runs while connect() is pending, when the adapter has no
    // connected socket to tear down yet.
    await adapter.dispose();
    expect(room.disconnectMock).not.toHaveBeenCalled();

    release();
    await starting;
    // The successful connection is still recorded and closed by dispose.
    expect(room.disconnectMock).toHaveBeenCalledTimes(1);
  });

  it("allows a fresh start after the room connection is refused", async () => {
    const room = new FakeRoom();
    room.connectImpl.mockRejectedValueOnce(new Error("token rejected"));
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());
    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "room_connect_failed", retryable: true },
    });
    const beforeRetry = events.length;

    await adapter.start(startInput());
    expect(room.connectImpl).toHaveBeenCalledTimes(2);
    expect(events.slice(beforeRetry)).toEqual([
      { type: "status", status: "connecting" },
      { type: "status", status: "ready" },
    ]);

    await adapter.dispose();
  });

  it("allows a fresh start after the worker stays silent", async () => {
    const room = new FakeRoom();
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
      openingTimeoutMs: 10,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    await adapter.start(startInput());
    await wait(30);
    expect(events.find((event) => event.type === "error")).toMatchObject({
      type: "error",
      error: { code: "worker_silent", retryable: true },
    });
    const beforeRetry = events.length;

    await adapter.start(startInput());
    expect(room.connectImpl).toHaveBeenCalledTimes(2);
    expect(events.slice(beforeRetry)).toEqual([
      { type: "status", status: "connecting" },
      { type: "status", status: "ready" },
    ]);

    await adapter.dispose();
  });

  it("keeps repeated start calls single-flight during a valid attempt", async () => {
    const room = new FakeRoom();
    let release: () => void = () => undefined;
    room.connectImpl.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            room.connected = true;
            resolve();
          };
        }),
    );
    const adapter = createRealtimeAdapter({
      kind: "interviewer",
      candidateName: null,
      room,
    });
    const events: ConversationEvent[] = [];
    adapter.subscribe((event) => events.push(event));

    const first = adapter.start(startInput());
    const second = adapter.start(startInput());
    await second;
    expect(room.connectImpl).toHaveBeenCalledTimes(1);

    release();
    await first;
    expect(events.filter((event) => event.type === "status" && event.status === "ready")).toHaveLength(
      1,
    );

    await adapter.dispose();
  });
});
