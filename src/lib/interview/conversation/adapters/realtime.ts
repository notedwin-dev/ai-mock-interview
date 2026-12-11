/**
 * Realtime conversation adapter: LiveKit room + worker-owned turn boundaries.
 *
 * This is the only module that knows a realtime speech-to-speech room exists.
 * The UI sees `ConversationEvent`s and the shared contract; it never sees a
 * room, a data topic, a participant identity or a provider. The adapter owns:
 *
 * - connecting to an already-dispatched room (the worker is started by the
 *   token route, not here),
 * - translating the worker's caption packets and the native transcription
 *   stream into ordered conversation events,
 * - publishing a typed answer to the worker over the reliable data channel,
 * - waiting for the planner worker's `done` packet before disconnecting (the
 *   interviewer's save is confirmed by the page, so it disconnects at once).
 *
 * The worker owns everything that costs money or must be persisted: it speaks
 * the greeting and the closing, it commits voice and typed answers, and the
 * planner worker emits `done` only after its own save succeeded. The browser
 * never persists a realtime turn and never speaks a second closing or a
 * greeting line.
 *
 * The injected `RealtimeRoom` is a structural port, not a livekit-client
 * import. The page wiring wraps the real `Room` (which is why `connect` takes
 * no arguments here: the wrapper captures the minted url/token). Event names
 * deliberately use LiveKit's wire values so the wrapper can pass them through
 * unchanged.
 */

import type {
  ConversationAdapter,
  ConversationErrorInfo,
  ConversationEvent,
  ConversationKind,
  ConversationStart,
  ConversationStatus,
  DiscardResult,
  TurnSource,
} from "../contract";
import {
  CAPTION_TOPIC,
  LK_TRANSCRIPTION_TOPIC,
  CAPTION_TEXT_MAX_CHARS,
  TYPED_TURN_MAX_CHARS,
  TYPED_TURN_TOPIC,
} from "@/lib/utils/constants";

/* ------------------------------- room port -------------------------------- */

/** Event names with the same string values as livekit-client's RoomEvent. */
export const REALTIME_ROOM_EVENT = {
  dataReceived: "dataReceived",
  transcriptionReceived: "transcriptionReceived",
  activeSpeakersChanged: "activeSpeakersChanged",
  disconnected: "disconnected",
  /**
   * LiveKit's `AudioPlaybackStatusChanged`. A browser can refuse to autoplay
   * remote audio; the event tells the surface to offer `startAudio()` from a
   * user gesture instead of leaving the interviewer silent.
   */
  audioPlaybackChanged: "audioPlaybackChanged",
} as const;

export type RealtimeRoomEvent =
  (typeof REALTIME_ROOM_EVENT)[keyof typeof REALTIME_ROOM_EVENT];

export type RealtimeRoomListener = (...args: unknown[]) => void;

/** Minimal participant info the adapter reads from native transcriptions. */
export interface RealtimeTextStreamParticipant {
  readonly identity?: string;
}

/** The subset of TextStreamReader the adapter iterates. */
export interface RealtimeTextStreamInfo {
  readonly id?: string;
  readonly attributes?: Record<string, string>;
}

export interface RealtimeTextStreamReader extends AsyncIterable<string> {
  readonly info?: RealtimeTextStreamInfo;
}

export type RealtimeTextStreamHandler = (
  reader: RealtimeTextStreamReader,
  participant: RealtimeTextStreamParticipant,
) => void | Promise<void>;

/** The subset of livekit-client's TranscriptionSegment the adapter reads. */
export interface RealtimeTranscriptionSegment {
  readonly id?: string;
  readonly text?: string;
  readonly final?: boolean;
}

/**
 * The room capability the adapter requires. A thin wrapper around a connected
 * LiveKit `Room` can satisfy this; the adapter never reads provider config,
 * never mints a token and never reconnects on its own.
 *
 * `publishData` must be the real LiveKit `localParticipant.publishData`: the
 * worker reads typed input from the reliable data channel and validates the
 * sender identity itself. The adapter sends `{ text }` on TYPED_TURN_TOPIC and
 * never persists a turn through an HTTP route. `publishData` resolving only
 * means the publication request settled, never that the worker received it, so
 * a typed answer is additionally gated on `workerPresent`.
 */
export interface RealtimeRoom {
  readonly localParticipant: {
    readonly identity?: string;
    /** Returns when the publication request settles; may reject on denial. */
    setMicrophoneEnabled(enabled: boolean): Promise<unknown>;
    /**
     * Publishes one reliable data packet. The page wiring forwards this to
     * LiveKit's `LocalParticipant.publishData` unchanged.
     */
    publishData(
      data: Uint8Array,
      options: { topic: string; reliable: boolean },
    ): Promise<unknown>;
  };
  /**
   * Whether the worker participant is in the room right now.
   *
   * LiveKit does not buffer a data packet for a participant that is absent: the
   * publication resolves and the packet is dropped. A typed answer must not be
   * reported as committed on that path, so the adapter rejects it while this is
   * explicitly `false` and lets the surface keep the draft.
   *
   * Optional on purpose. A port that cannot observe participants (test fakes,
   * the parity harness) leaves it `undefined`, and the adapter then keeps its
   * previous always-ready behaviour instead of refusing every typed answer. The
   * LiveKit wiring must report `remoteParticipants.size > 0`, because the worker
   * is the only remote participant in these rooms.
   */
  readonly workerPresent?: boolean;
  /** Connects using credentials captured by the page wiring. */
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  registerTextStreamHandler(topic: string, handler: RealtimeTextStreamHandler): void;
  unregisterTextStreamHandler(topic: string): void;
  on(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void;
  off(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void;
  /**
   * True while the browser refuses to play remote audio. A surface listens for
   * `audioPlaybackChanged` and offers `startAudio()` from a click.
   */
  readonly audioPlaybackBlocked: boolean;
  /**
   * Resumes remote audio playback. Browsers require this to run from a user
   * gesture, so it is only ever called from a control the user clicks.
   */
  startAudio(): Promise<void>;
}

/* -------------------------------- options --------------------------------- */

/** One turn the server already persisted for this interview session. */
export interface RealtimeHistoryTurn {
  speaker: "interviewer" | "candidate";
  text: string;
  itemId?: string | null;
}

export interface RealtimeAdapterOptions {
  kind: ConversationKind;
  /**
   * Accepted for contract parity. Realtime content is produced by the worker
   * (it is dispatched with the greeting/ready instruction), so this adapter
   * never speaks it and never adds a browser-side greeting line.
   */
  candidateName: string | null;
  room: RealtimeRoom;
  /**
   * How long to wait for the worker's opening caption before reporting worker
   * silence. The greeting is worker-owned, so silence is the only failure the
   * browser can detect at the start of the call.
   */
  openingTimeoutMs?: number;
  /**
   * How long the planner waits for its worker's `done` packet after `finish()`.
   * Mirrors the existing room's closing safety wait. The interviewer does not
   * wait: its save is confirmed by the page before `finish()` is called.
   */
  finishTimeoutMs?: number;
  /**
   * Window in which an identical final from a different caption source is
   * treated as the same turn echoed twice (native transcription + data packet).
   */
  crossSourceEchoWindowMs?: number;
  /**
   * Returns the turns already persisted for this session, oldest first. When
   * provided, `start` emits them as final captions after the room connects and
   * before any live frame is reduced, so a reload or a rejoin shows the
   * transcript the server already holds instead of an empty panel. The loader
   * is called during `start` and is never retried automatically; a rejected
   * load is non-fatal and leaves the live conversation untouched.
   */
  loadHistory?: () => Promise<readonly RealtimeHistoryTurn[]>;
}

/* ------------------------------- internals -------------------------------- */

type Speaker = "interviewer" | "candidate";

/**
 * Data packets are authoritative; native transcription is a fallback. The two
 * native channels are distinguished so one can suppress the other's echo.
 */
type CaptionSource = "data" | "native-text" | "native-segment";

interface TrackedItem {
  text: string;
  final: boolean;
  revision?: number;
  /**
   * True when this item was emitted from the server's persisted history. The
   * server copy is authoritative, so a live replay of the same id is dropped by
   * `acceptFrame` rather than rendered a second time.
   */
  hydrated?: boolean;
}

/** One caption frame before reduction, buffered while history is loading. */
interface CaptionInput {
  speaker: Speaker;
  text: string;
  itemId?: string;
  final: boolean;
  revision?: number;
  source: CaptionSource;
}

interface NativeFinal {
  speaker: Speaker;
  text: string;
  source: CaptionSource;
  at: number;
}

const DEFAULT_OPENING_TIMEOUT_MS = 30_000;
const DEFAULT_FINISH_TIMEOUT_MS = 12_000;
const DEFAULT_ECHO_WINDOW_MS = 3_000;
const NATIVE_TEXT_MAX_CHARS = 4_000;
/**
 * Prefix of the caption ids this adapter invents for LiveKit's native
 * transcription fallback. The worker never issues an id with this prefix: it
 * keys its own candidate captions by the ids it publishes on CAPTION_TOPIC.
 * Naming a synthetic id in a discard would therefore match no buffered
 * utterance and, because the id is present, would also stop the worker from
 * applying its own last-caption fallback, so the replaced answer could still be
 * persisted beside the typed one.
 */
const NATIVE_CAPTION_ID_PREFIX = "native:";
/**
 * The worker publishes at most `CAPTION_TEXT_MAX_CHARS` of any caption
 * (`captionPublisher.publish` in `scripts/livekit-agent.mjs`), while a typed
 * answer may be submitted up to `TYPED_TURN_MAX_CHARS`. A typed answer's
 * confirmation caption is therefore a prefix of the submitted text, not
 * necessarily the text itself, so both sides of the echo lookup are keyed by
 * this same truncation. The length lives in the shared constants module so the
 * worker and this adapter cannot drift apart.
 */
const WORKER_CAPTION_MAX_CHARS = CAPTION_TEXT_MAX_CHARS;

/** The text the worker will publish for a caption carrying `text`. */
function workerCaptionText(text: string): string {
  return text.slice(0, WORKER_CAPTION_MAX_CHARS);
}

/** True when the worker issued this caption id, i.e. the adapter did not. */
function isWorkerCaptionId(id: string): boolean {
  return !id.startsWith(NATIVE_CAPTION_ID_PREFIX);
}
/**
 * The worker rejects a longer packet, and the existing hook caps the draft input
 * at the same shared value; the adapter trims defensively before it publishes.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function identityOf(value: unknown): string | undefined {
  const identity = asRecord(value)?.identity;
  return typeof identity === "string" ? identity : undefined;
}

function speakerForIdentity(identity: string | undefined): Speaker {
  return (identity ?? "").startsWith("candidate") ? "candidate" : "interviewer";
}

function speakerForRole(value: unknown): Speaker | null {
  if (value === "agent" || value === "interviewer") return "interviewer";
  if (value === "candidate") return "candidate";
  return null;
}

function safeRevision(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function errorInfo(
  code: string,
  message: string,
  retryable: boolean,
): ConversationErrorInfo {
  return { code, message, retryable };
}

/**
 * A typed commit that was cancelled because the room it was queued for is no
 * longer usable. Nothing was published, so the caller must keep the
 * candidate's text instead of treating the turn as sent. The code separates
 * this expected cancellation from a failed publication, which is retryable;
 * the message is safe to show.
 */
export class RealtimeTurnCancelledError extends Error {
  readonly info: ConversationErrorInfo;
  /** Mirrors `info.code` so a caller can match it without adapter imports. */
  readonly code: string;
  /** Mirrors `info.retryable`; a cancelled turn is never retried. */
  readonly retryable: boolean;

  constructor() {
    const info = errorInfo(
      "turn_cancelled",
      "Your answer was not sent because the interview connection closed.",
      false,
    );
    super(info.message);
    this.name = "RealtimeTurnCancelledError";
    this.info = info;
    this.code = info.code;
    this.retryable = info.retryable;
  }
}

/**
 * A typed commit refused because the worker participant is not in the room.
 * LiveKit does not buffer a data packet for an absent receiver, so publishing
 * would resolve while the answer was dropped; reporting it as committed would
 * clear the candidate's draft for a turn the interviewer never saw. The turn is
 * retryable once the worker joins, and the caller keeps the draft meanwhile.
 */
export class RealtimeWorkerNotReadyError extends Error {
  readonly info: ConversationErrorInfo;
  /** Mirrors `info.code` so a caller can match it without adapter imports. */
  readonly code: string;
  /** Mirrors `info.retryable`; an unsent answer may be sent again. */
  readonly retryable: boolean;

  constructor() {
    const info = errorInfo(
      "worker_not_ready",
      "The AI interviewer is not in the room yet. Your answer stays in the box - send it again once the interviewer joins.",
      true,
    );
    super(info.message);
    this.name = "RealtimeWorkerNotReadyError";
    this.info = info;
    this.code = info.code;
    this.retryable = info.retryable;
  }
}

/* -------------------------------- adapter --------------------------------- */

export function createRealtimeAdapter(
  options: RealtimeAdapterOptions,
): ConversationAdapter {
  const { kind, room } = options;
  // Content options are intentionally unused: the worker owns greeting,
  // ready-pause wording and the closing. Referenced so the contract input is
  // documented rather than silently ignored.
  void options.candidateName;

  const openingTimeoutMs = options.openingTimeoutMs ?? DEFAULT_OPENING_TIMEOUT_MS;
  const finishTimeoutMs = options.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;
  const echoWindowMs = options.crossSourceEchoWindowMs ?? DEFAULT_ECHO_WINDOW_MS;

  const listeners = new Set<(event: ConversationEvent) => void>();
  const boundListeners: Array<{
    event: RealtimeRoomEvent;
    listener: RealtimeRoomListener;
  }> = [];

  let started = false;
  let disposed = false;
  /** A terminal transport failure or completed call; late packets are dropped. */
  let closed = false;
  let connected = false;
  let disconnecting = false;
  /** The teardown in progress, so a fresh start can wait for it. */
  let disconnectPending: Promise<void> | null = null;

  let openingDelivered = false;
  let openingItemId: string | null = null;
  let openingTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * True while `start` is loading persisted history. Live caption frames that
   * arrive during that window are queued so the hydrated turns are reduced
   * first, oldest first, instead of being interleaved with (or losing their
   * place behind) the room's live traffic.
   */
  let hydrating = false;
  const pendingCaptions: CaptionInput[] = [];

  let doneReceived = false;
  let doneEmitted = false;
  let finishRequested = false;
  let finishResolve: (() => void) | null = null;
  let finishTimer: ReturnType<typeof setTimeout> | null = null;

  let speaking = false;

  /**
   * Whether the local microphone track is published, as far as this adapter
   * knows. `start` publishes no track, so the initial state is muted; only
   * `setMic` and `stopCapture` change it after a successful provider call. The
   * discard result reports capture only when this is true, because speech
   * captured by a muted track never reaches the worker.
   */
  let microphoneOn = false;

  /**
   * Caption id the worker published for the latest candidate utterance. It
   * lets `discardSpoken` tell the worker which utterance a typed answer
   * replaced, instead of the browser deciding what is stored.
   */
  let lastCandidateCaptionItemId: string | null = null;
  /** The in-flight discard publication typed commits must wait behind. */
  let discardPublish: Promise<void> | null = null;

  /** Per-item acceptance store: partial regressions and replayed finals lose. */
  const tracked = new Map<string, TrackedItem>();
  /**
   * Items whose final was an empty retraction, keyed to the retraction
   * revision. A delayed partial carrying an older revision must not revive the
   * line; a frame that proves it is newer may reuse the id for a fresh line.
   */
  const retracted = new Map<string, number | undefined>();
  /** Speakers whose authoritative CAPTION_TOPIC stream has been seen. */
  const dataSpeakers = new Set<Speaker>();
  /** Recent finals, used only to drop a cross-source echo of the same turn. */
  const recentFinals: NativeFinal[] = [];

  /** Typed answers in flight, keyed by the exact submitted text. */
  const pendingPublishes = new Map<string, Promise<void>>();
  /**
   * Submitted typed answers awaiting the worker's typed caption confirmation,
   * keyed by the caption text the worker will publish for them (see
   * `workerCaptionText`). The worker re-publishes a typed answer as a candidate
   * caption with a `candidate-typed-*` id; that caption is this same turn, not
   * a second voice answer, so the first confirmation consumes one count.
   */
  const typedEchoes = new Map<string, number>();
  /**
   * Persisted candidate/interviewer turns from the legacy history shape, which
   * carries no item id. A live replay of one of these is matched by speaker and
   * text once, so older saved rows do not render twice after a rejoin.
   */
  const legacyHydrated: Array<{ speaker: Speaker; text: string }> = [];
  let typedCounter = 0;
  let nativeCounter = 0;

  function emit(event: ConversationEvent): void {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A surface listener must never break the transport.
      }
    }
  }

  function emitStatus(status: ConversationStatus): void {
    emit({ type: "status", status });
  }

  function fail(code: string, message: string): void {
    if (disposed || doneEmitted) return;
    emit({ type: "error", error: errorInfo(code, message, true) });
  }

  function clearOpeningTimer(): void {
    if (openingTimer !== null) {
      clearTimeout(openingTimer);
      openingTimer = null;
    }
  }

  function clearFinishTimer(): void {
    if (finishTimer !== null) {
      clearTimeout(finishTimer);
      finishTimer = null;
    }
  }

  async function safeDisconnect(): Promise<void> {
    if (!connected || disconnecting) return;
    disconnecting = true;
    connected = false;
    const pending = (async () => {
      try {
        await room.disconnect();
      } catch {
        // The call is already over; a failed teardown must not be reported as a
        // conversation error on top of the real outcome.
      }
    })();
    disconnectPending = pending;
    try {
      await pending;
    } finally {
      if (disconnectPending === pending) disconnectPending = null;
      disconnecting = false;
    }
  }

  /* --------------------------- caption reduction -------------------------- */

  /**
   * One item contributes one line. A late partial may not overwrite its final,
   * a stale revision loses, and a shorter partial is only a correction when a
   * strictly newer revision proves it. Returns false when the frame must be
   * ignored.
   */
  function acceptFrame(
    itemId: string,
    text: string,
    final: boolean,
    revision: number | undefined,
    hydrated = false,
  ): boolean {
    const blank = text.trim().length === 0;
    if (retracted.has(itemId)) {
      // A retracted item stays silent until a frame proves it is newer than the
      // retraction. A delayed partial published before the retraction carries
      // an older revision and must not revive the line; empty frames stay
      // ignored.
      if (blank) return false;
      const retractedAt = retracted.get(itemId);
      if (
        revision !== undefined &&
        retractedAt !== undefined &&
        revision < retractedAt
      ) {
        return false;
      }
      retracted.delete(itemId);
      tracked.delete(itemId);
    }
    const previous = tracked.get(itemId);
    // A hydrated item is the server's persisted copy of this turn. Any later
    // live frame with the same id is that same line, whatever revision it
    // carries, so it loses here before it can render twice.
    if (previous?.hydrated) return false;
    if (previous?.final && !final) return false;
    if (
      revision !== undefined &&
      previous?.revision !== undefined &&
      revision < previous.revision
    ) {
      return false;
    }
    if (
      previous &&
      previous.text === text &&
      previous.final === final &&
      previous.revision === revision
    ) {
      return false;
    }
    if (
      previous &&
      !final &&
      text.length < previous.text.length &&
      !(
        revision !== undefined &&
        previous.revision !== undefined &&
        revision > previous.revision
      )
    ) {
      return false;
    }

    // An empty final is the worker's retraction: it removes an abandoned draft
    // instead of committing a fallback sentence. Every later empty frame for
    // the same item is ignored; a non-empty re-emission revives it above.
    if (final && blank) {
      retracted.set(itemId, revision);
    }
    tracked.set(
      itemId,
      hydrated
        ? { text, final, revision, hydrated: true }
        : { text, final, revision },
    );
    return true;
  }

  function isCrossSourceEcho(
    speaker: Speaker,
    text: string,
    source: CaptionSource,
  ): boolean {
    const now = Date.now();
    return recentFinals.some(
      (entry) =>
        entry.speaker === speaker &&
        entry.text === text &&
        entry.source !== source &&
        now - entry.at <= echoWindowMs,
    );
  }

  function rememberFinal(
    speaker: Speaker,
    text: string,
    source: CaptionSource,
  ): void {
    recentFinals.push({ speaker, text, source, at: Date.now() });
    if (recentFinals.length > 16) {
      recentFinals.splice(0, recentFinals.length - 16);
    }
  }

  function releaseTypedEcho(text: string): void {
    const key = workerCaptionText(text);
    const count = typedEchoes.get(key);
    if (count === undefined) return;
    if (count <= 1) {
      typedEchoes.delete(key);
    } else {
      typedEchoes.set(key, count - 1);
    }
  }

  function consumeTypedEcho(text: string): boolean {
    const key = workerCaptionText(text);
    if (!typedEchoes.has(key)) return false;
    releaseTypedEcho(key);
    return true;
  }

  /**
   * Suppress the first live replay of a legacy persisted turn whose id was not
   * stored. Only one match is consumed, so a later genuine answer with the same
   * words and its own id still renders.
   */
  function consumeLegacyReplay(speaker: Speaker, text: string): boolean {
    const index = legacyHydrated.findIndex(
      (turn) => turn.speaker === speaker && turn.text === text,
    );
    if (index < 0) return false;
    legacyHydrated.splice(index, 1);
    return true;
  }

  /**
   * Accept one live caption frame. While persisted history is loading, the
   * frame is queued and reduced after the hydrated turns, so a rejoin cannot
   * put a new live line ahead of older persisted ones.
   */
  function handleCaption(input: CaptionInput): void {
    if (disposed || closed) return;
    if (hydrating) {
      pendingCaptions.push(input);
      return;
    }
    reduceCaption(input);
  }

  /**
   * Translate one caption frame into contract events.
   *
   * - The first final interviewer line is the worker's opening. Its partials
   *   are suppressed so the greeting is never rendered truncated and never
   *   duplicated when the final arrives.
   * - A later final interviewer line is a `reply` (it replaces its partial).
   * - Candidate finals are `caption` events plus a voice `turnCommitted`
   *   observation: the worker, not this adapter, owns a voice commit.
   * - An empty final is a `retract` event with its item id, never a blank
   *   caption and never a fallback line.
   */
  function reduceCaption(input: CaptionInput): void {
    if (disposed || closed) return;
    const { speaker, text, itemId, final, source } = input;
    const blankFinal = final && text.trim().length === 0;

    if (itemId !== undefined) {
      if (!acceptFrame(itemId, text, final, input.revision)) return;
      // The opening was already rendered from this item; its later non-empty
      // frames must not add a second interviewer line.
      if (itemId === openingItemId && !blankFinal) return;
    } else if (blankFinal) {
      return;
    }

    if (blankFinal) {
      if (itemId === undefined) return;
      // The line the candidate was looking at is gone, so a later discard has
      // no buffered utterance to name.
      if (itemId === lastCandidateCaptionItemId) {
        lastCandidateCaptionItemId = null;
      }
      emit({ type: "retract", speaker, itemId });
      return;
    }
    if (text.trim().length === 0) return;

    // The planner worker re-publishes a typed answer as a final candidate
    // caption with a `candidate-typed-*` id. That is the confirmation of the
    // typed commit, not a second voice answer: one identity, one committed
    // answer. A spoken final always has a different id, so it stays separate
    // even when the words repeat.
    if (
      final &&
      speaker === "candidate" &&
      itemId !== undefined &&
      itemId.startsWith("candidate-typed-") &&
      // Slice the published text exactly as the worker keys it: trimming first
      // moves a truncation boundary that falls on a space, so the key would no
      // longer match the worker's and the echo would become a second answer.
      consumeTypedEcho(text)
    ) {
      return;
    }
    // A legacy history row carries no item id, so the live replay of that turn
    // cannot be recognised by identity. Match it once by speaker and text at
    // the history-to-live boundary instead of appending the saved answer again.
    if (
      final &&
      itemId !== undefined &&
      consumeLegacyReplay(speaker, text.trim())
    ) {
      return;
    }

    if (final && isCrossSourceEcho(speaker, text, source)) return;
    if (final) rememberFinal(speaker, text, source);

    if (speaker === "interviewer" && !openingDelivered) {
      if (!final) return;
      openingDelivered = true;
      openingItemId = itemId ?? null;
      clearOpeningTimer();
      emit({ type: "opening", text: text.trim() });
      return;
    }

    if (speaker === "interviewer") {
      if (final) {
        emit(
          itemId === undefined
            ? { type: "reply", text }
            : { type: "reply", text, itemId },
        );
      } else {
        emit(
          itemId === undefined
            ? { type: "caption", speaker, text, final: false }
            : { type: "caption", speaker, text, itemId, final: false },
        );
      }
      return;
    }

    // Record only a caption that was actually rendered as the candidate's
    // speech, and only from the worker's own data channel. The typed echo above
    // returns before this point, so its `candidate-typed-*` id can never become
    // the discard target, and a native fallback caption (whose id this adapter
    // invented) is never recorded either.
    if (speaker === "candidate" && source === "data" && itemId !== undefined) {
      lastCandidateCaptionItemId = itemId;
    }
    emit(
      itemId === undefined
        ? { type: "caption", speaker, text, final }
        : { type: "caption", speaker, text, itemId, final },
    );
    if (final) {
      // Worker-owned voice commit. The id is the caption item so a replay is
      // dropped by identity while a genuine repeated answer keeps its own item.
      const id = itemId === undefined ? undefined : `voice:${itemId}`;
      emit(
        id === undefined
          ? { type: "turnCommitted", text: text.trim(), source: "voice" }
          : { type: "turnCommitted", text: text.trim(), source: "voice", id },
      );
    }
  }

  /* ------------------------------ wire input ------------------------------ */

  function handleDataPacket(
    payload: unknown,
    _participant: unknown,
    _kind: unknown,
    topic: unknown,
  ): void {
    if (disposed || closed || topic !== CAPTION_TOPIC) return;
    if (!(payload instanceof Uint8Array)) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return; // A malformed packet never affects the call.
    }
    const packet = asRecord(parsed);
    if (!packet) return;

    if (packet.done === true) {
      handleDonePacket();
      return;
    }

    const speaker = speakerForRole(packet.speaker);
    if (!speaker || typeof packet.text !== "string") return;
    dataSpeakers.add(speaker);

    const itemId =
      typeof packet.itemId === "string" && packet.itemId.length > 0
        ? packet.itemId
        : undefined;
    handleCaption({
      speaker,
      text: packet.text,
      ...(itemId === undefined ? {} : { itemId }),
      final: packet.isFinal === true,
      revision: safeRevision(packet.revision),
      source: "data",
    });
  }

  function handleTranscription(value: unknown, participant: unknown): void {
    if (disposed || closed) return;
    if (!Array.isArray(value)) return;
    const speaker = speakerForIdentity(identityOf(participant));
    // The data channel is authoritative once it speaks for this participant;
    // native segments then only echo the same turns.
    if (dataSpeakers.has(speaker)) return;

    for (const entry of value) {
      const segment = asRecord(entry);
      if (!segment || segment.final !== true) continue;
      if (typeof segment.text !== "string" || segment.text.trim().length === 0) {
        continue;
      }
      const id =
        typeof segment.id === "string" && segment.id.length > 0
          ? segment.id
          : `segment-${++nativeCounter}`;
      handleCaption({
        speaker,
        text: segment.text,
        itemId: `${NATIVE_CAPTION_ID_PREFIX}${id}`,
        final: true,
        source: "native-segment",
      });
    }
  }

  /**
   * Native text streams are a fallback. Deltas are accumulated, not emitted
   * one by one: CAPTION_TOPIC already streams partials, and appending a native
   * partial for the same turn would render the answer twice. A closed stream is
   * a completed segment, so its full text is emitted as a final only when the
   * authoritative data channel has not spoken for that participant.
   */
  const handleNativeStream: RealtimeTextStreamHandler = async (
    reader,
    participant,
  ) => {
    if (disposed) return;
    const speaker = speakerForIdentity(participant.identity);
    const suppress = dataSpeakers.has(speaker);
    let buffer = "";
    try {
      for await (const delta of reader) {
        if (disposed) return;
        if (!suppress) {
          buffer = (buffer + delta).slice(-NATIVE_TEXT_MAX_CHARS);
        }
      }
    } catch {
      // A cancelled stream is normal when the agent changes turns. A partial
      // cancellation is not a committed answer.
      return;
    }
    if (disposed || buffer.trim().length === 0) return;
    // Data may have started while the stream was open; it owns the turn then.
    if (dataSpeakers.has(speaker)) return;

    const attributes = reader.info?.attributes ?? {};
    const key =
      attributes["lk.segment_id"] || reader.info?.id || `stream-${++nativeCounter}`;
    handleCaption({
      speaker,
      text: buffer,
      itemId: `${NATIVE_CAPTION_ID_PREFIX}${key}`,
      final: true,
      source: "native-text",
    });
  };

  function handleSpeakers(value: unknown): void {
    if (disposed || closed) return;
    const speakers = Array.isArray(value) ? value : [];
    const localIdentity = room.localParticipant.identity;
    const next = speakers.some((entry) => {
      const identity = identityOf(entry);
      return identity === undefined || identity !== localIdentity;
    });
    if (next === speaking) return;
    speaking = next;
    emit({ type: "speaking", speaking: next });
  }

  function handleDisconnected(): void {
    if (disposed) return;
    connected = false;
    if (doneReceived || doneEmitted) return;
    closed = true;
    clearOpeningTimer();
    clearFinishTimer();
    fail(
      "room_disconnected",
      "The live room disconnected. Rejoin to continue the interview.",
    );
    const resolve = finishResolve;
    finishResolve = null;
    resolve?.();
  }

  /* --------------------------------- finish -------------------------------- */

  async function completeDone(): Promise<void> {
    if (doneEmitted) return;
    doneEmitted = true;
    closed = true;
    clearOpeningTimer();
    clearFinishTimer();
    emit({ type: "done" });
    const resolve = finishResolve;
    finishResolve = null;
    await safeDisconnect();
    resolve?.();
  }

  function handleDonePacket(): void {
    if (doneReceived || disposed) return;
    doneReceived = true;
    void completeDone();
  }

  function handleFinishTimeout(): void {
    finishTimer = null;
    if (doneReceived || doneEmitted || disposed) return;
    closed = true;
    clearOpeningTimer();
    fail(
      "worker_done_timeout",
      "The AI interviewer did not confirm the end of the call. Try again.",
    );
    const resolve = finishResolve;
    finishResolve = null;
    void safeDisconnect();
    resolve?.();
  }

  function armOpeningTimer(): void {
    clearOpeningTimer();
    openingTimer = setTimeout(() => {
      openingTimer = null;
      if (disposed || closed || openingDelivered) return;
      closed = true;
      clearFinishTimer();
      fail(
        "worker_silent",
        "The AI interviewer did not start the conversation in time. Try again.",
      );
      const resolve = finishResolve;
      finishResolve = null;
      void safeDisconnect();
      resolve?.();
      // Opening silence is a startup failure, not a spent session: allow a
      // retry on this instance while the page may offer a fresh-adapter rejoin.
      resetStartupFailure();
    }, openingTimeoutMs);
  }

  /* ------------------------------- history --------------------------------- */

  /**
   * Render one persisted turn. Persisted rows are final and already ordered by
   * the server, so they become captions and the shared projection supplies the
   * interviewer/candidate label. The first interviewer row still claims opening
   * detection, exactly as a live final does, so a later live greeting is a
   * reply and the worker-silence timer is not armed on top of a transcript
   * that has already opened.
   */
  function emitHydratedTurn(turn: RealtimeHistoryTurn): void {
    const text = turn.text.trim();
    if (text.length === 0) return;
    const itemId =
      typeof turn.itemId === "string" && turn.itemId.length > 0
        ? turn.itemId
        : undefined;
    if (itemId !== undefined) {
      // The same identity store as live frames, so a live replay of this id is
      // dropped instead of rendering the persisted turn twice.
      if (!acceptFrame(itemId, text, true, undefined, true)) return;
    } else {
      // Legacy rows have no id; keep them for the text-based replay check.
      legacyHydrated.push({ speaker: turn.speaker, text });
    }
    if (turn.speaker === "interviewer" && !openingDelivered) {
      openingDelivered = true;
      openingItemId = itemId ?? null;
      clearOpeningTimer();
    }
    emit(
      itemId === undefined
        ? { type: "caption", speaker: turn.speaker, text, final: true }
        : { type: "caption", speaker: turn.speaker, text, itemId, final: true },
    );
    if (turn.speaker === "candidate") {
      // A saved candidate answer is a committed turn, not a draft. The surface
      // appends committed candidate turns to the transcript; emitting only a
      // final caption would leave the restored answer invisible.
      emit(
        itemId === undefined
          ? { type: "turnCommitted", text, source: "voice" }
          : {
              type: "turnCommitted",
              text,
              source: "voice",
              id: `voice:${itemId}`,
            },
      );
    }
  }

  async function hydrateHistory(): Promise<void> {
    const loadHistory = options.loadHistory;
    if (loadHistory === undefined) return;
    let turns: readonly RealtimeHistoryTurn[] = [];
    try {
      turns = await loadHistory();
    } catch {
      // History is a convenience after a reload or rejoin, never a prerequisite
      // for speaking. A rejected load emits nothing, is never retried here (the
      // page owns any recovery) and leaves the live conversation untouched.
      return;
    }
    if (disposed || closed) return;
    for (const turn of turns) {
      if (disposed || closed) return;
      emitHydratedTurn(turn);
    }
  }

  function flushPendingCaptions(): void {
    if (pendingCaptions.length === 0) return;
    const queued = pendingCaptions.splice(0);
    for (const input of queued) {
      if (disposed || closed) return;
      reduceCaption(input);
    }
  }

  /* ------------------------------- wiring ---------------------------------- */

  function bind(event: RealtimeRoomEvent, listener: RealtimeRoomListener): void {
    room.on(event, listener);
    boundListeners.push({ event, listener });
  }

  function attachListeners(): void {
    bind(REALTIME_ROOM_EVENT.dataReceived, (...args) =>
      handleDataPacket(args[0], args[1], args[2], args[3]),
    );
    bind(REALTIME_ROOM_EVENT.transcriptionReceived, (...args) =>
      handleTranscription(args[0], args[1]),
    );
    bind(REALTIME_ROOM_EVENT.activeSpeakersChanged, (...args) =>
      handleSpeakers(args[0]),
    );
    bind(REALTIME_ROOM_EVENT.disconnected, () => handleDisconnected());
    try {
      room.registerTextStreamHandler(LK_TRANSCRIPTION_TOPIC, handleNativeStream);
    } catch {
      // Native transcription is a fallback; CAPTION_TOPIC still carries the
      // authoritative captions when a room cannot register a text handler.
    }
  }

  function detachListeners(): void {
    for (const entry of boundListeners) {
      try {
        room.off(entry.event, entry.listener);
      } catch {
        // A torn-down room may already have forgotten the listener.
      }
    }
    boundListeners.length = 0;
    try {
      room.unregisterTextStreamHandler(LK_TRANSCRIPTION_TOPIC);
    } catch {
      // No handler was registered, or the room is already gone.
    }
  }

  /**
   * A startup failure before `ready` is recoverable: the page builds a fresh
   * adapter for a rejoin, but a caller that retries this one must be able to
   * connect again. Reset only the pre-ready attempt state; a later disconnect
   * after `ready` stays terminal because the session/room pair is spent.
   */
  function resetStartupFailure(): void {
    started = false;
    hydrating = false;
    closed = false;
    pendingCaptions.length = 0;
    clearOpeningTimer();
    detachListeners();
  }

  /**
   * Describe the discard target for `discardSpoken`.
   *
   * Precedence, highest first:
   * 1. A non-blank `itemId` supplied by the hook, when the worker issued it.
   *    The hook owns the transcript the candidate is looking at, and the
   *    adapter's own record can lag it (for example when a frame is held back),
   *    so the hook's id wins. A blank or whitespace-only id counts as absent
   *    rather than being published; a supplied id is published verbatim,
   *    untrimmed, because the worker keys captions by the exact id it issued.
   * 2. With no usable argument, this adapter's latest visible candidate
   *    caption. That is the only local record of an utterance on screen, and it
   *    is recorded only from the worker's own CAPTION_TOPIC packets, so it
   *    always names an utterance the worker issued.
   * 3. With neither, publish no id and let the worker drop its own buffered
   *    utterance.
   *
   * An id this adapter invented for the native transcription fallback is not
   * usable in step 1: the worker never issued it, so naming it would drop
   * nothing and would also skip the worker's last-caption fallback. Such a line
   * falls through to steps 2-3, which keeps a worker-issued id working and
   * otherwise lets the worker drop the utterance the candidate saw replaced.
   */
  function discardTarget(
    itemId: string | undefined,
  ): { type: "discard-spoken"; itemId?: string } {
    const supplied =
      itemId !== undefined &&
      itemId.trim().length > 0 &&
      isWorkerCaptionId(itemId)
        ? itemId
        : null;
    const target = supplied ?? lastCandidateCaptionItemId;
    return target === null
      ? { type: "discard-spoken" }
      : { type: "discard-spoken", itemId: target };
  }

  const adapter: ConversationAdapter = {
    kind,

    async start(input: ConversationStart): Promise<void> {
      // The worker is dispatched with the greeting and the ready instruction.
      // Reading the input here keeps the contract explicit without speaking a
      // browser-side line.
      void input.candidateName;
      void input.greeting;
      void input.asksReady;

      if (disposed || started) return;
      started = true;
      emitStatus("connecting");
      // Live frames are held until the persisted history has been reduced, so
      // a rejoin never puts today's traffic ahead of turns the server already
      // holds. With no loader this is false and nothing is buffered.
      hydrating = options.loadHistory !== undefined;
      // A previous startup failure may still be tearing its socket down. Wait
      // for that teardown so the fresh connection is not closed by the old
      // disconnect, and re-check disposal while waiting.
      const teardown = disconnectPending;
      if (teardown !== null) await teardown;
      if (disposed) return;
      // Listeners must exist before the connection can deliver the worker's
      // opening, so a fast first caption is never missed.
      attachListeners();

      try {
        await room.connect();
      } catch {
        // A refused connection is a terminal startup failure, not a dead
        // adapter: clear the attempt so a retry on this instance can connect.
        resetStartupFailure();
        fail(
          "room_connect_failed",
          "The live room could not be reached. Your room token may have been refused.",
        );
        return;
      }
      // Record the connection before the disposal check: if dispose() ran while
      // connect() was pending it saw `connected === false`, so this is the first
      // point where that path can actually disconnect the socket.
      connected = true;
      if (disposed) {
        hydrating = false;
        pendingCaptions.length = 0;
        void safeDisconnect();
        return;
      }
      await hydrateHistory();
      if (disposed) {
        hydrating = false;
        pendingCaptions.length = 0;
        void safeDisconnect();
        return;
      }
      if (closed) {
        hydrating = false;
        pendingCaptions.length = 0;
        return;
      }
      emitStatus("ready");
      hydrating = false;
      flushPendingCaptions();
      if (!openingDelivered) armOpeningTimer();
    },

    async commitTurn(text: string, source: TurnSource): Promise<void> {
      // Voice answers are committed and persisted by the worker (it owns the
      // final transcript). This adapter must not send them again. The
      // observation is emitted from the caption stream instead, source "voice".
      if (source === "voice") return;
      // A typed answer that reaches a closed adapter was already accepted by
      // the surface (which cleared its draft). Resolving here would silently
      // lose it, so report a cancellation the surface can act on. A replaced
      // adapter's rejection is ignored by the caller it no longer belongs to.
      if (disposed || closed) throw new RealtimeTurnCancelledError();

      const trimmed = text.trim().slice(0, TYPED_TURN_MAX_CHARS);
      if (!trimmed) return;
      // LiveKit does not buffer a data packet for a participant that is not in
      // the room: `publishData` still resolves and the answer is dropped. An
      // explicitly absent worker therefore refuses the turn before anything is
      // claimed or published, so the surface keeps the candidate's draft and
      // can retry once the interviewer joins. `undefined` means the port cannot
      // observe participants and keeps the always-ready behaviour.
      if (room.workerPresent === false) throw new RealtimeWorkerNotReadyError();
      // Coalesce only an answer that is still in flight. The contract's
      // once-only rule covers retrying one submission; a later turn that
      // happens to repeat the words (another "Yes") is a new answer.
      const inFlight = pendingPublishes.get(trimmed);
      if (inFlight) return inFlight;

      // Local identity for the reducer only. The worker assigns persistence
      // identity; no browser-generated id is trusted or transmitted.
      const id = `typed-${++typedCounter}`;
      const pending = (async () => {
        // Claim the worker's typed confirmation before publishing: the caption
        // can arrive before publishData resolves, and it must be recognised as
        // this turn rather than a second voice answer. Keyed by the caption text
        // the worker will publish, which is a prefix of a long answer.
        const echoKey = workerCaptionText(trimmed);
        typedEchoes.set(echoKey, (typedEchoes.get(echoKey) ?? 0) + 1);
        // A typed answer supersedes the spoken utterance it replaced. Its
        // discard must reach the worker before this text, or the superseded
        // final transcript could still be persisted as a second answer. A
        // failed discard is reported by `discardSpoken` and must not hold the
        // typed answer the candidate actually submitted.
        let sent = false;
        try {
          if (discardPublish !== null) {
            try {
              await discardPublish;
            } catch {
              // Deliberately ignored here; see above.
            }
          }
          // New in v6: waiting for the discard can outlive the adapter. A
          // dispose() or disconnect during that wait must not publish a typed
          // packet into a room that is already gone, so re-check before
          // sending and report the cancellation. Resolving here would tell the
          // surface the answer was committed when nothing was sent, and the
          // surface has already cleared the draft.
          if (disposed || closed) throw new RealtimeTurnCancelledError();
          // A worker can also leave while a discard is in flight. Nothing
          // rechecks presence between here and the publish, and an absent
          // receiver drops the packet without an error, so refuse it and let the
          // surface retry once the worker is back.
          if (room.workerPresent === false) throw new RealtimeWorkerNotReadyError();
          // The worker reads typed input from this reliable data channel and
          // validates the sender identity itself. Publishing is the entire
          // browser-side commit for a realtime typed turn.
          await room.localParticipant.publishData(
            new TextEncoder().encode(JSON.stringify({ text: trimmed })),
            { topic: TYPED_TURN_TOPIC, reliable: true },
          );
          sent = true;
          emit({ type: "turnCommitted", text: trimmed, source: "typed", id });
        } catch (error) {
          // Neither a cancellation nor a missing worker is a publication
          // failure: nothing was sent, and the caller's own handling keeps the
          // draft. Rethrow them unchanged so the surface shows their message
          // instead of a generic transport failure.
          if (
            error instanceof RealtimeTurnCancelledError ||
            error instanceof RealtimeWorkerNotReadyError
          ) {
            throw error;
          }
          // Anything else is a failed publication, which the surface may retry.
          const message =
            error instanceof Error && error.message
              ? error.message
              : "Your answer could not be sent. Try again.";
          emit({
            type: "error",
            error: errorInfo("typed_turn_failed", message, true),
          });
          throw error instanceof Error ? error : new Error(message);
        } finally {
          if (!sent) releaseTypedEcho(trimmed);
          pendingPublishes.delete(trimmed);
        }
      })();

      pendingPublishes.set(trimmed, pending);
      return pending;
    },

    async flushSpoken(): Promise<void> {
      // A voice turn boundary is worker-owned (VAD/endpointing), so there is
      // nothing to flush for voice. A typed draft is published immediately by
      // commitTurn; this waits for any publication already in flight so a mute
      // gesture cannot resolve before the typed answer reached the channel.
      if (pendingPublishes.size === 0) return;
      await Promise.allSettled([...pendingPublishes.values()]);
    },

    async setMic(on: boolean): Promise<void> {
      if (disposed || closed) return;
      // Realtime deliberately keeps barge-in: the candidate may talk over the
      // interviewer. The half-duplex mic gate belongs to composed playback and
      // is NOT applied here.
      try {
        await room.localParticipant.setMicrophoneEnabled(on);
        microphoneOn = on;
      } catch {
        const message =
          "Microphone unavailable - you can listen to the interviewer.";
        fail("mic_unavailable", message);
        // The surface flips its mic state only after this resolves, so enabling
        // must reject when the track never started. Disabling can stay a
        // best-effort teardown because the surface is moving to the safe state.
        // The tracked state is left unchanged when the provider call fails: an
        // enable that never started is still muted, and a failed disable may
        // still be publishing.
        if (on) throw new Error(message);
      }
    },

    async stopCapture(): Promise<void> {
      if (disposed || closed) return;
      // The worker owns voice capture and persistence; the browser never posts
      // a voice turn. Completion therefore only needs to release the local
      // microphone. Publishing, committing, or touching typed state here would
      // create a turn after the save started, which is exactly what stopCapture
      // exists to prevent.
      try {
        await room.localParticipant.setMicrophoneEnabled(false);
        microphoneOn = false;
      } catch {
        // Best-effort, like a mute: the surface is moving to the safe state and
        // must not receive a second failure during completion.
      }
    },

    async discardSpoken(itemId?: string): Promise<DiscardResult> {
      // No usable room remains, so speech captured after this point cannot
      // reach the provider: `resumed` must be false, not true. Nothing is
      // published and the microphone is never touched.
      if (disposed || closed) return { resumed: false };
      // Realtime voice is buffered and committed by the worker, so the browser
      // cannot drop an utterance locally. It only says which displayed caption
      // a typed answer replaced; the worker decides what is dropped. The local
      // microphone is not restarted either: it keeps publishing (or stays
      // muted) exactly as it was, so `resumed` mirrors the tracked microphone
      // state instead of assuming capture is live in a connected room.
      //
      // The target comes from `discardTarget`: the hook's worker-issued
      // `itemId` wins, then this adapter's latest visible candidate caption,
      // then no id. A native fallback caption is never named, because the
      // worker did not issue that id; an id-less packet is what lets the worker
      // drop the utterance through its own last-caption fallback.
      //
      // Packet shape, shared with `scripts/livekit-agent.mjs`:
      //   { "type": "discard-spoken", "itemId": "candidate-..." }
      // published on TYPED_TURN_TOPIC, reliable. `itemId` is omitted when no
      // worker-issued candidate caption was seen. The worker marks that
      // utterance superseded, so its later partials and final are neither
      // published nor persisted, while the next utterance (a new id) commits
      // normally.
      // Marking is idempotent. An older agent ignores the packet because its
      // typed-turn parser requires a string `text`, so the packet is safe
      // during a rolling deploy; such an agent keeps the old double-save
      // behaviour until it is redeployed.
      const packet = discardTarget(itemId);
      const pending = (async () => {
        await room.localParticipant.publishData(
          new TextEncoder().encode(JSON.stringify(packet)),
          { topic: TYPED_TURN_TOPIC, reliable: true },
        );
      })();
      discardPublish = pending;
      try {
        await pending;
      } finally {
        if (discardPublish === pending) discardPublish = null;
      }
      // The publication can settle after the room dropped, and a discard can
      // run while the microphone is muted. Neither carries later speech to the
      // provider, so only a connected room with a publishing microphone
      // reports capture resumed.
      if (disposed || closed || !connected || !microphoneOn) {
        return { resumed: false };
      }
      return { resumed: true };
    },

    async finish(closing: string): Promise<void> {
      // The worker speaks the closing after its save succeeded. The browser
      // must never speak it again, so `closing` is only the contract's proof
      // that persistence resolved; it is not rendered here.
      void closing;
      if (disposed) return;
      if (doneReceived) {
        await completeDone();
        return;
      }
      if (finishRequested) {
        if (finishResolve !== null) {
          await new Promise<void>((resolve) => {
            const previous = finishResolve;
            finishResolve = () => {
              previous?.();
              resolve();
            };
          });
        }
        return;
      }

      finishRequested = true;
      emitStatus("finishing");
      // The interviewer's save is the browser's end-interview request, which
      // already resolved before the hook called finish(). Only the planner's
      // worker publishes a `done` packet, so waiting for one here would keep a
      // finished interview connected until the timeout. Disconnect now and
      // report done; the planner keeps the bounded worker wait below.
      if (kind === "interviewer") {
        await completeDone();
        return;
      }
      finishTimer = setTimeout(handleFinishTimeout, finishTimeoutMs);
      await new Promise<void>((resolve) => {
        finishResolve = resolve;
      });
    },

    subscribe(listener: (event: ConversationEvent) => void): () => void {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      clearOpeningTimer();
      clearFinishTimer();
      detachListeners();
      const resolve = finishResolve;
      finishResolve = null;
      listeners.clear();
      await safeDisconnect();
      resolve?.();
    },
  };

  return adapter;
}
