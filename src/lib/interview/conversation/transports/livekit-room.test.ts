import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConnectionState,
  RoomEvent,
  type Room,
} from "livekit-client";
import {
  REALTIME_ROOM_EVENT,
  type RealtimeRoomListener,
} from "../adapters/realtime";
import {
  INTERVIEW_CREDENTIALS_PREFIX,
  PLANNER_CREDENTIALS_PATH,
  attachRemoteAudio,
  attachRoomListener,
  createIdempotentAsyncAction,
  createLiveKitRoom,
  createLiveKitRoomWith,
  detachRoomListener,
  parseGenerationId,
  parseRoomCredentials,
  publishDataOptions,
  roomConstructorOptions,
  roomTokenRequest,
  toLiveKitRoomEvent,
  type RemoteAudioSink,
  type RoomEventEmitter,
} from "./livekit-room";

/* ------------------------------- fake emitter ----------------------------- */

/**
 * Minimal stand-in for the room's emitter. The real Room is only constructed
 * (never connected) in the factory tests below; no WebRTC simulation is
 * involved.
 */
class FakeRoomEmitter implements RoomEventEmitter {
  private readonly handlers = new Map<
    RoomEvent,
    Set<RealtimeRoomListener>
  >();

  on(event: RoomEvent, listener: RealtimeRoomListener): void {
    let registered = this.handlers.get(event);
    if (registered === undefined) {
      registered = new Set();
      this.handlers.set(event, registered);
    }
    registered.add(listener);
  }

  off(event: RoomEvent, listener: RealtimeRoomListener): void {
    const registered = this.handlers.get(event);
    registered?.delete(listener);
    if (registered?.size === 0) this.handlers.delete(event);
  }

  count(event: RoomEvent): number {
    return this.handlers.get(event)?.size ?? 0;
  }

  emit(event: RoomEvent, ...args: unknown[]): void {
    for (const listener of [...(this.handlers.get(event) ?? [])]) {
      listener(...args);
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Minimal Room double for orchestration tests: it knows just enough to satisfy
 * the transport's post-connect invariant. There is no signaling or WebRTC.
 */
function createFakeRoom(
  emitter: FakeRoomEmitter = new FakeRoomEmitter(),
): Room {
  const room = {
    state: ConnectionState.Disconnected as ConnectionState,
    canPlaybackAudio: true,
    startAudio: vi.fn(async () => {
      room.canPlaybackAudio = true;
      emitter.emit(RoomEvent.AudioPlaybackStatusChanged);
    }),
    localParticipant: {
      identity: "",
      setMicrophoneEnabled: async () => undefined,
      publishData: async () => undefined,
    },
    on: (event: RoomEvent, listener: RealtimeRoomListener) =>
      emitter.on(event, listener),
    off: (event: RoomEvent, listener: RealtimeRoomListener) =>
      emitter.off(event, listener),
    registerTextStreamHandler: () => {},
    unregisterTextStreamHandler: () => {},
    connect: async () => {
      room.state = ConnectionState.Connected;
      room.localParticipant.identity = "candidate-1";
    },
    disconnect: async () => {
      room.state = ConnectionState.Disconnected;
    },
  };
  return room as unknown as Room;
}

/* -------------------------------- token routes ---------------------------- */

describe("roomTokenRequest", () => {
  it("requests the interview route with an encoded invitation token", () => {
    expect(roomTokenRequest("interview", "inv/with space+plus")).toEqual({
      path: `${INTERVIEW_CREDENTIALS_PREFIX}/inv%2Fwith%20space%2Bplus/webrtc/token`,
      init: { method: "POST" },
    });
  });

  it("defaults to the interview route", () => {
    expect(roomTokenRequest(undefined, "invitation-1").path).toBe(
      `${INTERVIEW_CREDENTIALS_PREFIX}/invitation-1/webrtc/token`,
    );
  });

  it("requests the planner generation route without a token", () => {
    expect(roomTokenRequest("planner", undefined)).toEqual({
      path: PLANNER_CREDENTIALS_PATH,
      init: { method: "POST" },
    });
  });

  it("ignores an invitation token on the planner surface", () => {
    expect(roomTokenRequest("planner", "not-used").path).toBe(
      PLANNER_CREDENTIALS_PATH,
    );
  });

  it("rejects a missing, empty or blank interview token", () => {
    for (const token of [undefined, "", "   "]) {
      expect(() => roomTokenRequest("interview", token)).toThrow(
        /requires an invitation token/,
      );
    }
  });
});

describe("parseRoomCredentials", () => {
  it("keeps only the room url and token", () => {
    expect(
      parseRoomCredentials({
        id: "generation-1",
        url: "wss://live.example.test",
        token: "jwt-value",
      }),
    ).toEqual({ url: "wss://live.example.test", token: "jwt-value" });
  });

  it("rejects a response without both non-empty strings", () => {
    expect(parseRoomCredentials(null)).toBeNull();
    expect(parseRoomCredentials("body")).toBeNull();
    expect(parseRoomCredentials([])).toBeNull();
    expect(parseRoomCredentials({ token: "jwt-value" })).toBeNull();
    expect(parseRoomCredentials({ url: "wss://live.example.test" })).toBeNull();
    expect(
      parseRoomCredentials({ url: "", token: "jwt-value" }),
    ).toBeNull();
    expect(
      parseRoomCredentials({ url: "wss://live.example.test", token: "" }),
    ).toBeNull();
    expect(
      parseRoomCredentials({ url: 1, token: "jwt-value" }),
    ).toBeNull();
  });
});

describe("parseGenerationId", () => {
  it("accepts a non-empty id and ignores missing or blank ids", () => {
    expect(parseGenerationId({ id: "generation-1" })).toBe("generation-1");
    expect(parseGenerationId({})).toBeUndefined();
    expect(parseGenerationId({ id: "" })).toBeUndefined();
    expect(parseGenerationId({ id: "   " })).toBeUndefined();
    expect(parseGenerationId(null)).toBeUndefined();
  });
});

/* -------------------------------- event wiring ---------------------------- */

describe("LiveKit room events", () => {
  it("maps every port event to LiveKit's wire value", () => {
    expect(toLiveKitRoomEvent(REALTIME_ROOM_EVENT.dataReceived)).toBe(
      RoomEvent.DataReceived,
    );
    expect(toLiveKitRoomEvent(REALTIME_ROOM_EVENT.transcriptionReceived)).toBe(
      RoomEvent.TranscriptionReceived,
    );
    expect(
      toLiveKitRoomEvent(REALTIME_ROOM_EVENT.activeSpeakersChanged),
    ).toBe(RoomEvent.ActiveSpeakersChanged);
    expect(toLiveKitRoomEvent(REALTIME_ROOM_EVENT.disconnected)).toBe(
      RoomEvent.Disconnected,
    );
    expect(
      toLiveKitRoomEvent(REALTIME_ROOM_EVENT.audioPlaybackChanged),
    ).toBe(RoomEvent.AudioPlaybackStatusChanged);

    // The adapter deliberately publishes LiveKit's own strings; a rename in
    // either module must fail this contract.
    expect(RoomEvent.DataReceived).toBe(REALTIME_ROOM_EVENT.dataReceived);
    expect(RoomEvent.TranscriptionReceived).toBe(
      REALTIME_ROOM_EVENT.transcriptionReceived,
    );
    expect(RoomEvent.ActiveSpeakersChanged).toBe(
      REALTIME_ROOM_EVENT.activeSpeakersChanged,
    );
    expect(RoomEvent.Disconnected).toBe(REALTIME_ROOM_EVENT.disconnected);
    expect(RoomEvent.AudioPlaybackStatusChanged).toBe(
      REALTIME_ROOM_EVENT.audioPlaybackChanged,
    );
  });

  it("forwards every data packet argument unchanged and detaches by reference", () => {
    const emitter = new FakeRoomEmitter();
    const listener = vi.fn();

    attachRoomListener(emitter, REALTIME_ROOM_EVENT.dataReceived, listener);
    expect(emitter.count(RoomEvent.DataReceived)).toBe(1);

    const payload = new Uint8Array([1, 2, 3]);
    const participant = { identity: "agent-1" };
    emitter.emit(
      RoomEvent.DataReceived,
      payload,
      participant,
      1,
      "lk.caption",
      0,
      "agent-1",
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]).toEqual([
      payload,
      participant,
      1,
      "lk.caption",
      0,
      "agent-1",
    ]);

    detachRoomListener(emitter, REALTIME_ROOM_EVENT.dataReceived, listener);
    expect(emitter.count(RoomEvent.DataReceived)).toBe(0);
    emitter.emit(RoomEvent.DataReceived, payload);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

/* ------------------------------- data options ----------------------------- */

describe("publishDataOptions", () => {
  it("passes the topic and reliable flag through unchanged", () => {
    expect(publishDataOptions("lk.typed_turn", true)).toEqual({
      topic: "lk.typed_turn",
      reliable: true,
    });
    expect(publishDataOptions("lk.caption", false)).toEqual({
      topic: "lk.caption",
      reliable: false,
    });
  });
});

describe("roomConstructorOptions", () => {
  it("keeps the hook defaults when no device preferences are supplied", () => {
    expect(roomConstructorOptions({})).toEqual({
      adaptiveStream: true,
      dynacast: true,
    });
  });

  it("forwards provided capture and output preferences unchanged", () => {
    const audioCaptureDefaults = { deviceId: "mic-1" };
    const audioOutput = { deviceId: "speaker-1" };

    const result = roomConstructorOptions({
      audioCaptureDefaults,
      audioOutput,
    });

    expect(result).toEqual({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults,
      audioOutput,
    });
    expect(result.audioCaptureDefaults).toBe(audioCaptureDefaults);
    expect(result.audioOutput).toBe(audioOutput);
  });

  it("drops null device preferences", () => {
    expect(
      roomConstructorOptions({
        audioCaptureDefaults: null,
        audioOutput: null,
      }),
    ).toEqual({
      adaptiveStream: true,
      dynacast: true,
    });
  });
});

/* ------------------------------ idempotent teardown ----------------------- */

describe("createIdempotentAsyncAction (disconnect gate)", () => {
  it("runs a teardown once for concurrent and later calls", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const action = vi.fn(async () => {
      await gate;
    });
    const disconnect = createIdempotentAsyncAction(action);

    const first = disconnect();
    const second = disconnect();
    expect(action).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);

    release?.();
    await Promise.all([first, second]);

    const third = disconnect();
    expect(third).toBe(first);
    await third;
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("does not retry a failed teardown", async () => {
    const failure = new Error("disconnect failed");
    const action = vi.fn(async () => {
      throw failure;
    });
    const disconnect = createIdempotentAsyncAction(action);

    await expect(disconnect()).rejects.toBe(failure);
    await expect(disconnect()).rejects.toBe(failure);
    expect(action).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------- factory wiring -------------------------- */

describe("createLiveKitRoom (constructed, not connected)", () => {
  it("rejects an interview room without a token before any request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const port = createLiveKitRoom({});

    await expect(port.connect()).rejects.toThrow(
      /requires an invitation token/,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    await port.disconnect();
  });

  it("mints planner credentials through the generation route", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "generation-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const port = createLiveKitRoom({ surface: "planner" });

    await expect(port.connect()).rejects.toThrow(
      /token response was invalid/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(PLANNER_CREDENTIALS_PATH, {
      method: "POST",
    });

    await port.disconnect();
  });

  it("requests encoded interview credentials and reports a refusal", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    const port = createLiveKitRoom({
      token: "inv/1",
      candidateName: "Ada",
      surface: "interview",
    });

    await expect(port.connect()).rejects.toThrow(
      /token request failed \(403\)/,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `${INTERVIEW_CREDENTIALS_PREFIX}/inv%2F1/webrtc/token`,
      { method: "POST" },
    );

    await port.disconnect();
  });

  it("returns the same disconnect promise so teardown cannot run twice", async () => {
    const port = createLiveKitRoom({ token: "invitation-1" });

    const first = port.disconnect();
    const second = port.disconnect();
    expect(second).toBe(first);
    await first;

    expect(port.disconnect()).toBe(first);
    await expect(port.disconnect()).resolves.toBeUndefined();
  });
});

/* --------------------------- generation id handoff ------------------------ */

describe("createLiveKitRoom generation id", () => {
  const credentials = {
    url: "wss://live.example.test",
    token: "jwt-value",
  };

  function stubCredentials(body: unknown): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("keeps the planner generation id after connect resolves", async () => {
    const fetchMock = stubCredentials({
      id: "generation-1",
      ...credentials,
    });
    const port = createLiveKitRoomWith(
      { surface: "planner" },
      () => createFakeRoom(),
    );

    await expect(port.connect()).resolves.toBeUndefined();
    expect(port.generationId).toBe("generation-1");
    expect(fetchMock).toHaveBeenCalledWith(PLANNER_CREDENTIALS_PATH, {
      method: "POST",
    });

    await port.disconnect();
  });

  it("leaves the generation id undefined on the interview surface", async () => {
    stubCredentials({
      id: "not-for-interview",
      ...credentials,
    });
    const port = createLiveKitRoomWith(
      { token: "invitation-1" },
      () => createFakeRoom(),
    );

    await expect(port.connect()).resolves.toBeUndefined();
    expect(port.generationId).toBeUndefined();

    await port.disconnect();
  });

  it("connects without a generation id when the planner omits it", async () => {
    stubCredentials(credentials);
    const port = createLiveKitRoomWith(
      { surface: "planner" },
      () => createFakeRoom(),
    );

    await expect(port.connect()).resolves.toBeUndefined();
    expect(port.generationId).toBeUndefined();

    await port.disconnect();
  });
});

/* ------------------------------ remote audio ------------------------------ */

describe("remote audio hosting", () => {
  interface FakeAudioElement {
    autoplay: boolean;
    hidden: boolean;
    srcObject: unknown;
    pause: ReturnType<typeof vi.fn>;
    setAttribute: ReturnType<typeof vi.fn>;
  }

  function createAudioSink(): {
    sink: RemoteAudioSink;
    elements: HTMLAudioElement[];
    appended: HTMLAudioElement[];
    removed: HTMLAudioElement[];
    fakeElements: FakeAudioElement[];
  } {
    const elements: HTMLAudioElement[] = [];
    const fakeElements: FakeAudioElement[] = [];
    const appended: HTMLAudioElement[] = [];
    const removed: HTMLAudioElement[] = [];
    const sink: RemoteAudioSink = {
      createElement: () => {
        const fake: FakeAudioElement = {
          autoplay: false,
          hidden: false,
          srcObject: "stream",
          pause: vi.fn(),
          setAttribute: vi.fn(),
        };
        const element = fake as unknown as HTMLAudioElement;
        fakeElements.push(fake);
        elements.push(element);
        return element;
      },
      append: (element) => {
        appended.push(element);
      },
      remove: (element) => {
        removed.push(element);
      },
    };
    return { sink, elements, appended, removed, fakeElements };
  }

  function createAudioTrack(kind = "audio") {
    return {
      kind,
      attach: vi.fn<(element: HTMLAudioElement) => unknown>(),
      detach: vi.fn<(element?: HTMLAudioElement) => unknown>(),
    };
  }

  it("attaches an audio track and detaches it on dispose", () => {
    const track = createAudioTrack();
    const { sink, elements, appended, removed, fakeElements } = createAudioSink();

    const detach = attachRemoteAudio(track, sink);
    expect(detach).not.toBeNull();
    expect(appended).toEqual(elements);
    expect(track.attach).toHaveBeenCalledWith(elements[0]);

    detach?.();
    expect(track.detach).toHaveBeenCalledWith(elements[0]);
    expect(fakeElements[0]?.pause).toHaveBeenCalledTimes(1);
    expect(fakeElements[0]?.srcObject).toBeNull();
    expect(removed).toEqual(elements);

    detach?.();
    expect(track.detach).toHaveBeenCalledTimes(1);
    expect(removed).toEqual(elements);
  });

  it("does not host a non-audio track", () => {
    const track = createAudioTrack("video");
    const { sink, elements } = createAudioSink();

    expect(attachRemoteAudio(track, sink)).toBeNull();
    expect(elements).toHaveLength(0);
    expect(track.attach).not.toHaveBeenCalled();
  });

  it("hosts subscribed room audio and removes it on unsubscribe", () => {
    const emitter = new FakeRoomEmitter();
    const { sink, elements, removed } = createAudioSink();
    const port = createLiveKitRoomWith(
      { token: "invitation-1" },
      () => createFakeRoom(emitter),
      sink,
    );
    const track = createAudioTrack();

    emitter.emit(RoomEvent.TrackSubscribed, track, {}, {});
    expect(track.attach).toHaveBeenCalledWith(elements[0]);

    // A repeated subscribe for the same track must not create a second element.
    emitter.emit(RoomEvent.TrackSubscribed, track, {}, {});
    expect(elements).toHaveLength(1);

    emitter.emit(RoomEvent.TrackUnsubscribed, track, {}, {});
    expect(track.detach).toHaveBeenCalledWith(elements[0]);
    expect(removed).toEqual(elements);

    return port.disconnect();
  });

  it("removes every hosted element on dispose and on room disconnect", async () => {
    const emitter = new FakeRoomEmitter();
    const { sink, elements, removed } = createAudioSink();
    const port = createLiveKitRoomWith(
      { token: "invitation-1" },
      () => createFakeRoom(emitter),
      sink,
    );
    const first = createAudioTrack();
    const second = createAudioTrack();

    emitter.emit(RoomEvent.TrackSubscribed, first, {}, {});
    emitter.emit(RoomEvent.TrackSubscribed, second, {}, {});
    expect(elements).toHaveLength(2);

    // The room itself dropping the connection must not leave elements behind.
    emitter.emit(RoomEvent.Disconnected);
    expect(first.detach).toHaveBeenCalledTimes(1);
    expect(second.detach).toHaveBeenCalledTimes(1);
    expect(removed).toEqual(elements);

    // A later subscribe after disconnect is still tracked, and dispose clears it.
    const third = createAudioTrack();
    emitter.emit(RoomEvent.TrackSubscribed, third, {}, {});
    await port.disconnect();
    expect(third.detach).toHaveBeenCalledTimes(1);
    expect(removed).toEqual(elements);
  });

  it("does not host a track when there is no document sink", () => {
    const emitter = new FakeRoomEmitter();
    const port = createLiveKitRoomWith(
      { token: "invitation-1" },
      () => createFakeRoom(emitter),
      null,
    );
    const track = createAudioTrack();

    emitter.emit(RoomEvent.TrackSubscribed, track, {}, {});
    expect(track.attach).not.toHaveBeenCalled();

    return port.disconnect();
  });
});

/* ---------------------------- playback blocking --------------------------- */

describe("remote audio playback blocking", () => {
  interface PlaybackControls {
    canPlaybackAudio: boolean;
    startAudio: ReturnType<typeof vi.fn>;
  }

  it("reports blocked playback, resumes from the port, and clears on resume", async () => {
    const emitter = new FakeRoomEmitter();
    const room = createFakeRoom(emitter);
    const controls = room as unknown as PlaybackControls;
    const port = createLiveKitRoomWith(
      { token: "invitation-1" },
      () => room,
      null,
    );

    const reported: boolean[] = [];
    port.on(REALTIME_ROOM_EVENT.audioPlaybackChanged, () => {
      reported.push(port.audioPlaybackBlocked);
    });

    expect(port.audioPlaybackBlocked).toBe(false);

    // The browser refused autoplay after the remote track attached. LiveKit
    // reports that only through the event, so the transport must track it.
    controls.canPlaybackAudio = false;
    emitter.emit(RoomEvent.AudioPlaybackStatusChanged);
    expect(port.audioPlaybackBlocked).toBe(true);

    await port.startAudio();
    expect(controls.startAudio).toHaveBeenCalledTimes(1);
    expect(port.audioPlaybackBlocked).toBe(false);
    expect(reported).toEqual([true, false]);

    await port.disconnect();
    expect(emitter.count(RoomEvent.AudioPlaybackStatusChanged)).toBe(0);
  });
});

/* --------------------------- room construction ---------------------------- */

describe("createLiveKitRoom room construction", () => {
  it("passes device preferences to the Room factory", async () => {
    const audioCaptureDefaults = { deviceId: "mic-1" };
    const audioOutput = { deviceId: "speaker-1" };
    const createRoom = vi.fn(() => createFakeRoom());
    const port = createLiveKitRoomWith(
      { token: "invitation-1", audioCaptureDefaults, audioOutput },
      createRoom,
    );

    expect(createRoom).toHaveBeenCalledTimes(1);
    expect(createRoom).toHaveBeenCalledWith({
      adaptiveStream: true,
      dynacast: true,
      audioCaptureDefaults,
      audioOutput,
    });

    await port.disconnect();
  });
});
