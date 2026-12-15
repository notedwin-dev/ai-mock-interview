/**
 * LiveKit transport for the realtime conversation port.
 *
 * This is the only module that imports livekit-client. It adapts a concrete
 * `Room` to the structural `RealtimeRoom` port so the adapter and every UI
 * surface stay free of the provider SDK.
 *
 * Surface differences are configuration only: the planner and the interview
 * page mint their credentials through different existing routes. There is no
 * reconnect loop, no provider substitution and no fallback room. A failed
 * request or a failed connect rejects; the adapter reports the failure.
 */

import {
  ConnectionState,
  Room,
  RoomEvent,
  type RoomOptions,
  type TextStreamHandler,
} from "livekit-client";
import {
  REALTIME_ROOM_EVENT,
  type RealtimeRoom,
  type RealtimeRoomEvent,
  type RealtimeRoomListener,
  type RealtimeTextStreamHandler,
} from "../adapters/realtime";

/* -------------------------------- surfaces -------------------------------- */

export type LiveKitSurface = "planner" | "interview";

/** Credentials for the planner (generation) route. */
export const PLANNER_CREDENTIALS_PATH = "/api/v1/interviews/generation";

/** Prefix of the interview invitation credentials route. */
export const INTERVIEW_CREDENTIALS_PREFIX =
  "/api/v1/interviews/invitations";

export interface CreateLiveKitRoomOptions {
  /**
   * Invitation capability for the interview surface. The planner route creates
   * the generation itself, so the planner surface ignores this value.
   *
   * Optional at the type level because one factory serves both surfaces. The
   * interview surface rejects a missing or blank token at runtime.
   */
  token?: string;
  /**
   * Accepted for contract parity. The participant identity and display name
   * come from the server-minted token, and the worker owns the greeting.
   */
  candidateName?: string | null;
  /** Which existing route mints credentials. Defaults to "interview". */
  surface?: LiveKitSurface;
  /**
   * Audio capture preferences from the owning page, forwarded to the Room
   * constructor unchanged when provided. Omitted values keep LiveKit defaults.
   */
  audioCaptureDefaults?: unknown;
  /**
   * Audio output preferences from the owning page, forwarded to the Room
   * constructor unchanged when provided. Omitted values keep LiveKit defaults.
   */
  audioOutput?: unknown;
}

/* ------------------------------ room options ------------------------------ */

/**
 * Build the Room constructor options. Device preferences are forwarded only
 * when present; adaptive stream and dynacast keep the existing hook defaults.
 * The values are typed unknown at the factory boundary and narrowed here at
 * the single SDK boundary.
 */
export function roomConstructorOptions(options: {
  audioCaptureDefaults?: unknown;
  audioOutput?: unknown;
}): RoomOptions {
  const roomOptions: RoomOptions = {
    adaptiveStream: true,
    dynacast: true,
  };

  if (options.audioCaptureDefaults != null) {
    roomOptions.audioCaptureDefaults =
      options.audioCaptureDefaults as RoomOptions["audioCaptureDefaults"];
  }
  if (options.audioOutput != null) {
    roomOptions.audioOutput =
      options.audioOutput as RoomOptions["audioOutput"];
  }

  return roomOptions;
}

/* ------------------------------ token request ----------------------------- */

export interface RoomTokenRequest {
  readonly path: string;
  /** The existing routes take no body; the invitation token is in the path. */
  readonly init: { readonly method: "POST" };
}

/**
 * Resolve the credential request for a surface. This is the only place that
 * knows the routes, which keeps routing out of the factory and lets the shape
 * be tested without a browser.
 */
export function roomTokenRequest(
  surface: LiveKitSurface = "interview",
  invitationToken?: string,
): RoomTokenRequest {
  if (surface === "planner") {
    return { path: PLANNER_CREDENTIALS_PATH, init: { method: "POST" } };
  }

  if (typeof invitationToken !== "string" || invitationToken.trim() === "") {
    throw new Error(
      "The interview surface requires an invitation token to mint live room credentials.",
    );
  }

  return {
    path: `${INTERVIEW_CREDENTIALS_PREFIX}/${encodeURIComponent(invitationToken)}/webrtc/token`,
    init: { method: "POST" },
  };
}

export interface RoomCredentials {
  readonly url: string;
  readonly token: string;
}

/**
 * Read exactly the two fields the room needs. The planner route also returns a
 * generation id; unrelated fields are ignored rather than rejected.
 */
export function parseRoomCredentials(body: unknown): RoomCredentials | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  const url = record.url;
  const token = record.token;
  if (typeof url !== "string" || url === "") return null;
  if (typeof token !== "string" || token === "") return null;
  return { url, token };
}

/**
 * Read the planner generation id when the response carries one. A missing or
 * blank id is not an error: the room credentials are still usable.
 */
export function parseGenerationId(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return undefined;
  }
  const id = (body as Record<string, unknown>).id;
  if (typeof id !== "string" || id.trim() === "") return undefined;
  return id;
}

/* -------------------------------- events ---------------------------------- */

/**
 * The port deliberately uses LiveKit's wire values. Keeping the mapping
 * explicit means a future SDK rename is a compile error here instead of a
 * silently dead listener in a surface.
 */
const LIVEKIT_ROOM_EVENT: Record<RealtimeRoomEvent, RoomEvent> = {
  [REALTIME_ROOM_EVENT.dataReceived]: RoomEvent.DataReceived,
  [REALTIME_ROOM_EVENT.transcriptionReceived]: RoomEvent.TranscriptionReceived,
  [REALTIME_ROOM_EVENT.activeSpeakersChanged]: RoomEvent.ActiveSpeakersChanged,
  [REALTIME_ROOM_EVENT.disconnected]: RoomEvent.Disconnected,
  [REALTIME_ROOM_EVENT.audioPlaybackChanged]:
    RoomEvent.AudioPlaybackStatusChanged,
};

export function toLiveKitRoomEvent(event: RealtimeRoomEvent): RoomEvent {
  return LIVEKIT_ROOM_EVENT[event];
}

/**
 * The subset of the room emitter used for forwarding. The real `Room` narrows
 * each event to its own listener signature; the port listener is variadic and
 * must receive every LiveKit argument unchanged, so the transport bridges the
 * two with one localized cast.
 */
export interface RoomEventEmitter {
  on(event: RoomEvent, listener: RealtimeRoomListener): void;
  off(event: RoomEvent, listener: RealtimeRoomListener): void;
}

export function attachRoomListener(
  emitter: RoomEventEmitter,
  event: RealtimeRoomEvent,
  listener: RealtimeRoomListener,
): void {
  emitter.on(toLiveKitRoomEvent(event), listener);
}

export function detachRoomListener(
  emitter: RoomEventEmitter,
  event: RealtimeRoomEvent,
  listener: RealtimeRoomListener,
): void {
  emitter.off(toLiveKitRoomEvent(event), listener);
}

/* ------------------------------- data options ----------------------------- */

export interface PublishDataOptions {
  readonly topic: string;
  readonly reliable: boolean;
}

/** Build the exact options object handed to `LocalParticipant.publishData`. */
export function publishDataOptions(
  topic: string,
  reliable: boolean,
): PublishDataOptions {
  return { topic, reliable };
}

/* ----------------------------- remote audio ------------------------------- */

/**
 * Structural subset of a LiveKit remote track needed to host its audio. The
 * port deliberately does not expose tracks, so the transport binds the room's
 * own track events and forwards each audio track to an `<audio>` element.
 */
export interface RemoteAudioTrack {
  readonly kind?: string;
  attach(element: HTMLAudioElement): unknown;
  detach(element?: HTMLAudioElement): unknown;
}

/** The document operations the transport needs; tests supply a fake sink. */
export interface RemoteAudioSink {
  createElement(): HTMLAudioElement;
  append(element: HTMLAudioElement): void;
  remove(element: HTMLAudioElement): void;
}

/**
 * Host remote audio in the document. A subscribed remote track reaches the
 * speakers only after `track.attach(element)` and the element is in the
 * document; the element stays hidden so it never affects layout.
 */
export function createDocumentAudioSink(): RemoteAudioSink | null {
  if (typeof document === "undefined") return null;
  return {
    createElement: () => document.createElement("audio"),
    append: (element) => {
      element.autoplay = true;
      element.setAttribute("playsinline", "");
      element.hidden = true;
      document.body.appendChild(element);
    },
    remove: (element) => {
      element.remove();
    },
  };
}

function isRemoteAudioTrack(value: unknown): value is RemoteAudioTrack {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.kind === "audio" &&
    typeof candidate.attach === "function" &&
    typeof candidate.detach === "function"
  );
}

/**
 * Attach one subscribed remote track. Returns the disposer that detaches the
 * track and removes its element, or null for a non-audio or already-gone track.
 * The caller owns the returned disposer.
 */
export function attachRemoteAudio(
  track: RemoteAudioTrack,
  sink: RemoteAudioSink,
): (() => void) | null {
  if (track.kind !== "audio") return null;

  const element = sink.createElement();
  sink.append(element);
  try {
    track.attach(element);
  } catch {
    // A track that unpublishes between the event and this call has nothing to
    // attach; do not leave a stray element behind.
    sink.remove(element);
    return null;
  }

  let attached = true;
  return () => {
    if (!attached) return;
    attached = false;
    try {
      track.detach(element);
    } catch {
      // The SDK may already have detached a torn-down track.
    }
    try {
      element.pause();
    } catch {
      // A detached element may already be inert.
    }
    element.srcObject = null;
    sink.remove(element);
  };
}

/* ------------------------------- lifecycle -------------------------------- */

/**
 * Run an async teardown at most once. Concurrent and later calls receive the
 * same promise, including a rejected one: a teardown that failed is not
 * silently retried. The transport uses this for `disconnect()`, where LiveKit
 * itself also treats a second disconnect as a no-op.
 */
export function createIdempotentAsyncAction(
  action: () => Promise<void>,
): () => Promise<void> {
  let pending: Promise<void> | null = null;
  return () => {
    if (pending === null) {
      pending = action();
    }
    return pending;
  };
}

/* -------------------------------- factory --------------------------------- */

export type LiveKitRoom = RealtimeRoom & {
  /**
   * The generation id returned by the planner credential route. Only the
   * planner surface sets it; interview rooms leave it undefined. Callers that
   * only need the port can keep typing against RealtimeRoom.
   */
  readonly generationId?: string;

  /**
   * Whether anyone else is in the room yet. The adapter refuses to publish a
   * typed answer when the worker has not joined, because LiveKit does not
   * buffer data for a participant that is not connected - the packet would be
   * acknowledged and lost. The worker is the only remote participant the app
   * ever adds, so presence is the honest signal.
   */
  readonly workerPresent: boolean;

  /**
   * Every live audio track in the room (interviewer playback plus the
   * candidate's published microphone), for the review recording. Returns null
   * until any track exists; a muted microphone simply drops out of the stream.
   */
  recordingAudioStream(): MediaStream | null;
};

export function createLiveKitRoom(
  options: CreateLiveKitRoomOptions,
): LiveKitRoom {
  return createLiveKitRoomWith(
    options,
    (roomOptions) => new Room(roomOptions),
    createDocumentAudioSink(),
  );
}

/**
 * Internal seam: the public factory above always constructs a real Room. Tests
 * use this variant to observe orchestration without WebRTC or a live server.
 * The audio sink is injected so track hosting is tested without a DOM.
 */
export function createLiveKitRoomWith(
  options: CreateLiveKitRoomOptions,
  createRoom: (roomOptions: RoomOptions) => Room,
  audioSink: RemoteAudioSink | null = createDocumentAudioSink(),
): LiveKitRoom {
  const surface = options.surface ?? "interview";
  // Contract parity only: the participant identity and display name come from
  // the server-minted token, and the worker owns the greeting.
  void options.candidateName;

  // Constructed eagerly: the adapter registers listeners and text handlers
  // before it calls connect(), and those bindings must survive until the
  // credentials arrive. No connection is attempted until connect().
  const room = createRoom(roomConstructorOptions(options));
  const emitter = room as unknown as RoomEventEmitter;

  const listeners = new Map<RealtimeRoomEvent, Set<RealtimeRoomListener>>();
  const textHandlers = new Map<string, RealtimeTextStreamHandler>();

  let closed = false;
  let connectPromise: Promise<void> | null = null;
  let generationId: string | undefined;
  /**
   * Mirrors `Room.canPlaybackAudio` for the surface. The browser can refuse to
   * autoplay a subscribed remote track; LiveKit reports that through
   * `AudioPlaybackStatusChanged` rather than rejecting `track.attach`, so the
   * transport keeps the state and the page offers `startAudio()` from a click.
   */
  let audioPlaybackBlocked = false;

  /**
   * Remote audio tracks currently hosted in the document, keyed by the track
   * object. The map keeps the matching disposer so an unsubscribe or a terminal
   * teardown removes exactly its element.
   */
  const remoteAudio = new Map<RemoteAudioTrack, () => void>();

  const detachRemoteAudio = (track: RemoteAudioTrack): void => {
    const detach = remoteAudio.get(track);
    if (detach === undefined) return;
    remoteAudio.delete(track);
    detach();
  };

  const detachAllRemoteAudio = (): void => {
    for (const detach of [...remoteAudio.values()]) detach();
    remoteAudio.clear();
  };

  const handleTrackSubscribed: RealtimeRoomListener = (...args) => {
    if (audioSink === null) return;
    const track = args[0];
    if (!isRemoteAudioTrack(track) || remoteAudio.has(track)) return;
    const detach = attachRemoteAudio(track, audioSink);
    if (detach !== null) remoteAudio.set(track, detach);
  };

  const handleTrackUnsubscribed: RealtimeRoomListener = (...args) => {
    const track = args[0];
    if (!isRemoteAudioTrack(track)) return;
    detachRemoteAudio(track);
  };

  const handleTrackRoomDisconnected: RealtimeRoomListener = () => {
    detachAllRemoteAudio();
  };

  const handleAudioPlaybackStatusChanged: RealtimeRoomListener = () => {
    audioPlaybackBlocked = room.canPlaybackAudio === false;
  };

  // Bound at construction, before connect(), so a track that arrives with the
  // join response is never missed.
  emitter.on(RoomEvent.TrackSubscribed, handleTrackSubscribed);
  emitter.on(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
  emitter.on(RoomEvent.Disconnected, handleTrackRoomDisconnected);
  emitter.on(
    RoomEvent.AudioPlaybackStatusChanged,
    handleAudioPlaybackStatusChanged,
  );

  const disconnectOnce = createIdempotentAsyncAction(async () => {
    // Set before the first await so no new binding can be added while teardown
    // is in flight. Repeated calls reuse the same promise.
    closed = true;

    for (const topic of textHandlers.keys()) {
      try {
        room.unregisterTextStreamHandler(topic);
      } catch {
        // The room may already have dropped the handler.
      }
    }
    textHandlers.clear();

    for (const [event, registered] of listeners) {
      for (const listener of registered) {
        try {
          detachRoomListener(emitter, event, listener);
        } catch {
          // A disconnected room may already have forgotten the listener.
        }
      }
    }
    listeners.clear();

    emitter.off(RoomEvent.TrackSubscribed, handleTrackSubscribed);
    emitter.off(RoomEvent.TrackUnsubscribed, handleTrackUnsubscribed);
    emitter.off(RoomEvent.Disconnected, handleTrackRoomDisconnected);
    emitter.off(
      RoomEvent.AudioPlaybackStatusChanged,
      handleAudioPlaybackStatusChanged,
    );
    detachAllRemoteAudio();

    await room.disconnect();
  });

  const port: LiveKitRoom = {
    get generationId(): string | undefined {
      return generationId;
    },

    get workerPresent(): boolean {
      return room.remoteParticipants.size > 0;
    },

    recordingAudioStream(): MediaStream | null {
      const tracks: MediaStreamTrack[] = [];
      const participants = [
        room.localParticipant,
        ...room.remoteParticipants.values(),
      ];
      for (const participant of participants) {
        for (const publication of participant.audioTrackPublications.values()) {
          const track = publication.track?.mediaStreamTrack;
          if (track && track.readyState === "live") tracks.push(track);
        }
      }
      return tracks.length > 0 ? new MediaStream(tracks) : null;
    },

    localParticipant: {
      get identity(): string {
        return room.localParticipant.identity;
      },
      setMicrophoneEnabled(enabled: boolean): Promise<unknown> {
        return room.localParticipant.setMicrophoneEnabled(enabled);
      },
      publishData(
        data: Uint8Array,
        publishOptions: { topic: string; reliable: boolean },
      ): Promise<unknown> {
        // LiveKit 2.25 requires an ArrayBuffer-backed view. The port accepts
        // any Uint8Array, so copy SharedArrayBuffer-backed input rather than
        // asserting a narrower type at the SDK boundary.
        const bytes = new Uint8Array(data);
        return room.localParticipant.publishData(
          bytes,
          publishDataOptions(publishOptions.topic, publishOptions.reliable),
        );
      },
    },

    async connect(): Promise<void> {
      if (closed) {
        throw new Error(
          "The live room has already been disconnected and cannot reconnect.",
        );
      }
      if (connectPromise !== null) return connectPromise;

      const pending = (async () => {
        const request = roomTokenRequest(surface, options.token);

        let response: Response;
        try {
          response = await fetch(request.path, request.init);
        } catch (error) {
          throw new Error("The live room token request could not be sent.", {
            cause: error,
          });
        }

        if (!response.ok) {
          throw new Error(
            `The live room token request failed (${response.status}).`,
          );
        }

        let body: unknown;
        try {
          body = await response.json();
        } catch (error) {
          throw new Error("The live room token response was not valid JSON.", {
            cause: error,
          });
        }

        const credentials = parseRoomCredentials(body);
        if (credentials === null) {
          throw new Error("The live room token response was invalid.");
        }

        // Keep the planner generation id even if the room connect later fails:
        // the generation was already minted and the caller may need to clean it
        // up. Interview responses may carry an id; the adapter never sees it.
        if (surface === "planner") {
          generationId = parseGenerationId(body);
        }

        if (closed) {
          throw new Error(
            "The live room was disconnected before it finished connecting.",
          );
        }

        try {
          await room.connect(credentials.url, credentials.token);
        } catch (error) {
          throw new Error("The live room could not be connected.", {
            cause: error,
          });
        }

        // `Room.connect` resolves after the server's join response has set the
        // local participant's identity. Refuse to report ready if that did not
        // happen; the adapter turns a rejection into room_connect_failed.
        if (
          room.state !== ConnectionState.Connected ||
          room.localParticipant.identity === ""
        ) {
          throw new Error("The live room did not reach the connected state.");
        }
      })();

      connectPromise = pending;
      return pending;
    },

    disconnect: disconnectOnce,

    get audioPlaybackBlocked(): boolean {
      return audioPlaybackBlocked;
    },

    async startAudio(): Promise<void> {
      if (closed) return;
      await room.startAudio();
      // `startAudio` resumes every hosted element; the event usually follows,
      // but re-reading the flag keeps the surface correct without one.
      audioPlaybackBlocked = room.canPlaybackAudio === false;
    },

    registerTextStreamHandler(
      topic: string,
      handler: RealtimeTextStreamHandler,
    ): void {
      if (closed) return;
      // The port's reader/participant interfaces are structural subsets of
      // livekit-client's TextStreamHandler, so the same function is forwarded.
      room.registerTextStreamHandler(topic, handler as TextStreamHandler);
      textHandlers.set(topic, handler);
    },

    unregisterTextStreamHandler(topic: string): void {
      if (closed) return;
      textHandlers.delete(topic);
      room.unregisterTextStreamHandler(topic);
    },

    on(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void {
      if (closed) return;
      let registered = listeners.get(event);
      if (registered === undefined) {
        registered = new Set();
        listeners.set(event, registered);
      }
      if (registered.has(listener)) return;
      attachRoomListener(emitter, event, listener);
      registered.add(listener);
    },

    off(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void {
      const registered = listeners.get(event);
      if (registered === undefined || !registered.has(listener)) return;
      registered.delete(listener);
      if (registered.size === 0) listeners.delete(event);
      detachRoomListener(emitter, event, listener);
    },
  };

  return port;
}
