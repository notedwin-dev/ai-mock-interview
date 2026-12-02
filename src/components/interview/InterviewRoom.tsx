"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2, MessageSquare, Mic, MicOff, Send, X } from "lucide-react";
import { EndInterviewButton } from "@/components/interview/EndInterviewButton";
import { VoiceRoomPanels } from "@/components/interview/VoiceRoomPanels";
import { useStreamingAudio } from "@/components/interview/use-streaming-audio";
import { useOverlayFocusTrap } from "@/components/interview/use-overlay-focus-trap";
import { readStoredDevicePreferences } from "@/lib/interview/device-preferences";
import { acquisitionTrackEnabled } from "@/lib/interview/mute-intent";
import type { InvitationView } from "@/lib/interview/invitations";
import { evaluationModeLabel, ASR_SETUP_REQUIRED, ASR_UNAVAILABLE } from "@/lib/interview/labels";
import type { TranscriptEntry } from "@/lib/interview/room";

/**
 * Live interview room: two participant panels with AI states and a
 * chronological transcript in an independently openable overlay (never a
 * sidebar). All turns go through the token-scoped API; the camera is never an
 * AI input. Continuous speech recognition runs only while the candidate has
 * explicitly turned the microphone on; typed answers remain available
 * alongside it.
 */
/** Candidate-facing wording; storage-level message kinds stay out of the UI. */
function messageKindLabel(message: TranscriptEntry): string {
  if (message.speakerType === "candidate") return "Answer";
  if (message.messageKind === "primary_question") return "Question";
  if (message.messageKind === "follow_up_question") return "Follow-up";
  return "Interviewer";
}

/** Turn response body shared by the typed, batch and live answer paths. */
type TurnBody = {
  messages?: TranscriptEntry[];
  error?: { message: string };
  endCall?: boolean;
  audioBase64?: string | null;
  /** Format of audioBase64 from the server (Gemini WAV, other wires MP3). */
  audioMimeType?: string | null;
};

/** A live answer whose delivery failed, kept with its own idempotency key. */
type LiveRetry = {
  text: string;
  key: string;
  generation: number;
  /** Assessment unit open when the answer was submitted. A retry must not
   *  attach the answer to a different unit if the original one has closed. */
  unitId: string | null;
  lastSequence: number;
};

/** The latest assessment unit present in a transcript, or null before the first
 *  unit opens. Used to keep a retried answer in the unit it actually answered. */
function latestUnitId(messages: TranscriptEntry[]): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].assessmentUnitId) return messages[i].assessmentUnitId;
  }
  return null;
}

/** A settled turn: a null generation means room-lifetime state, which survives
 *  a mic restart; a number scopes the result to one recording generation. */
export type TurnResult<T> = { generation: number | null; body: T | null };

/** A capture rejected before its POST: only its own mic session may apply it. */
export function capturedTurnResult<T>(generation: number, body: T | null): TurnResult<T> {
  return { generation, body };
}

/** A response that was already submitted (or an explicit retry). Its generation
 *  is cleared so a mic restart cannot discard a successful reply — including
 *  an endCall — after the server has accepted it. */
export function submittedTurnResult<T>(body: T | null): TurnResult<T> {
  return { generation: null, body };
}

/** Bounds a teardown wait so mic-off cannot hang on a stalled request. */
function withDeadline<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!work) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

/**
 * Ordered turn-result queue shared by typed, batch and live answers. Capture
 * sequences are 1-based, so the first issued sequence is also the first slot
 * to consume — starting the consumer at 0 would strand every result. A result
 * that settles before an earlier capture waits in the queue instead of
 * overwriting it.
 */
export function createTurnOrderQueue<T>(apply: (value: T | null) => void) {
  let lastIssued = 0;
  let nextToConsume = 1;
  const pending = new Map<number, T | null>();
  return {
    /** Reserves the next capture-order slot (1, 2, 3, …). */
    issue(): number {
      lastIssued += 1;
      return lastIssued;
    },
    /** Stores a settled slot and consumes every consecutive settled slot. */
    settle(sequence: number, value: T | null): void {
      pending.set(sequence, value);
      while (pending.has(nextToConsume)) {
        const next = pending.get(nextToConsume) ?? null;
        pending.delete(nextToConsume);
        nextToConsume += 1;
        apply(next);
      }
    },
  };
}

/** Handshake outcome. A deliberate mic-off cancellation is NOT a failure. */
export type BridgeOpenResult = "opened" | "cancelled" | "failed";

/**
 * Post-await guard for a just-acquired microphone stream. A Mute click while
 * permission was pending, or a bridge handshake cancelled by mic-off, both
 * mean the acquired stream must be released and startup abandoned — before a
 * PCM relay (which no later teardown could stop) or a batch recorder starts.
 * A failed bridge is handled separately so its failure notice is preserved;
 * a Mute click on an already-open bridge is still finalized after draining.
 */
export function abandonAcquiredStream(input: {
  /** Live mute intent; omit when only the bridge outcome is being checked. */
  muted?: boolean;
  /** Null before the handshake; the bridge result once it settles. */
  bridge: BridgeOpenResult | null;
}): boolean {
  return input.muted === true || input.bridge === "cancelled";
}

export function InterviewRoom({ token, interview }: { token: string; interview: InvitationView }) {
  const [messages, setMessages] = useState<TranscriptEntry[]>([]);
  // Authoritative transcript for async retry bookkeeping; the render closure
  // used by an in-flight request may be older than the last applied turn.
  const messagesRef = useRef<TranscriptEntry[]>(messages);
  const [draft, setDraft] = useState("");
  // Live ASR draft shown immediately while the final turn is still being
  // persisted and answered. It is never a persisted message on its own.
  const [liveCaption, setLiveCaption] = useState("");
  const [state, setState] = useState<"listening" | "thinking" | "speaking">("listening");
  const {
    unlock: unlockAudio,
    playPcmStream,
    stop: stopStreamingAudio,
  } = useStreamingAudio();
  const [overlayOpen, setOverlayOpen] = useState(false);
  // The microphone starts off unless the candidate chose otherwise in the
  // waiting room; the ref stays authoritative for mute clicks made while
  // getUserMedia is pending.
  const [muted, setMuted] = useState(true);
  const mutedRef = useRef(muted);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/config`)
      .then(async (response) => {
        if (!response.ok) return null;
        const body = (await response.json().catch(() => null)) as { mode?: string } | null;
        return body?.mode === "stream" || body?.mode === "batch" ? body.mode : null;
      })
      .then((mode) => {
        if (active) asrModeRef.current = mode;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [token]);

  const [ended, setEnded] = useState(false);
  // A ref keeps the room-lifetime guard reliable inside in-flight async work,
  // whose closure would otherwise keep the pre-end value of `ended`.
  const endedRef = useRef(ended);
  // Independent of `endedRef`: a mic restart or end click closes the room while
  // the component stays mounted, but an unmounted room must never apply a late
  // reply and start audio playback after the candidate has navigated away.
  const roomMountedRef = useRef(false);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Waiting-room microphone choice, consumed by the next acquisition.
  const micIdRef = useRef<string | null>(null);
  // ASR mode prefetched on mount so the mic click can call getUserMedia
  // synchronously; mobile Safari drops the user gesture across awaits.
  const asrModeRef = useRef<"stream" | "batch" | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  // True while a getUserMedia request is in flight (ignores duplicate activation).
  const acquisitionPendingRef = useRef(false);
  // Generation identity: bumping it cancels a pending acquisition and any
  // in-flight transcription/turn submission from the previous mic session.
  const recordingGenerationRef = useRef(0);
  // The recorder whose onstop must NOT flush a final window (end/unmount).
  const cancelledRecorderRef = useRef<MediaRecorder | null>(null);
  // A transcription may only replace the draft it started from.
  const draftRevisionRef = useRef(0);
  // Monotonic applied-turn counter: a slow initial transcript load may not
  // overwrite messages once a turn has been applied.
  const appliedTurnsRef = useRef(0);
  // The opening turn is requested at most once per room mount.
  const openingRequestedRef = useRef(false);
  // Stable per-answer idempotency key for the TYPED draft. Spoken answers each
  // get their own key (see newVoiceKey) so two identical transcripts are not
  // mistaken for a retry of one another.
  const pendingKeyRef = useRef<{ text: string; key: string } | null>(null);
  // Each live answer that failed to reach the server is kept with its own key
  // so a second failure cannot hide or overwrite the first one's retry.
  const [liveRetries, setLiveRetries] = useState<LiveRetry[]>([]);
  // Playback callbacks are token-guarded so an older reply cannot change the
  // state of a newer one.
  const playbackTokenRef = useRef(0);
  // Unary (non-streamed) interviewer audio. The streamed Fish path is owned by
  // useStreamingAudio; this ref lets barge-in stop either one.
  const interviewerAudioRef = useRef<HTMLAudioElement | null>(null);
  // The batch recorder is stopped/restarted at each window boundary so every
  // submitted window is a complete, independently decodable recording.
  const batchLoopRef = useRef<{ stop: (finalFlush: boolean) => void } | null>(null);
  // Streaming ASR bridge state (Gemini Live transcription relay).
  const streamModeRef = useRef(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const streamIdRef = useRef<string | null>(null);
  // A typed answer owns the "thinking" lock until its own request settles;
  // a voice reply must not unlock the form early.
  const typedRequestPendingRef = useRef(false);
  // Results are applied in capture order, never in response order. The queue's
  // consumer starts at the first issued sequence (1), not at 0.
  const applyTurnResultRef = useRef<(body: TurnBody) => boolean>(() => true);
  const turnOrderRef = useRef(createTurnOrderQueue<TurnResult<TurnBody>>((next) => {
    if (!next?.body || endedRef.current || !roomMountedRef.current) return;
    // A null generation marks room-lifetime state (typed, retried or already
    // submitted), which must survive mic changes; pre-POST captures do not.
    if (next.generation !== null && next.generation !== recordingGenerationRef.current) return;
    applyTurnResultRef.current(next.body);
    // A typed request keeps the form locked until its own response arrives.
    if (!typedRequestPendingRef.current) setState("listening");
  }));
  // Turn POSTs are issued in capture order: a later window may transcribe
  // first, but its answer belongs to a later question and must not reach the
  // server before the earlier answer.
  const turnPostChainRef = useRef<Promise<void>>(Promise.resolve());
  // Reconnects emit a new stream id; queued PCM posts must be retargeted to it.
  const bridgeRetargetRef = useRef<((streamId: string) => void) | null>(null);
  // Last live-bridge failure, reported when the configured bridge cannot start.
  const bridgeErrorRef = useRef<string | null>(null);
  // A bridge still waiting for its "ready" ack. streamModeRef flips only on
  // that ack, so mic-off must cancel this pending bridge explicitly.
  const pendingBridgeRef = useRef<{ es: EventSource; cancel: () => void } | null>(null);

  /** Releases a track; an already-ended track is a no-op. */
  const stopCaptureTrack = useCallback((track: MediaStreamTrack) => {
    if (track.readyState !== "ended") track.stop();
  }, []);

  /** Stops capture and invalidates every pending result. Used on end/unmount
   *  so no microphone audio can outlive the room or post a late turn. */
  const releaseRecording = useCallback((cancelled: boolean) => {
    // End/unmount discards pending audio and prevents a batch-window restart.
    batchLoopRef.current?.stop(false);
    playbackTokenRef.current += 1;
    const interviewerAudio = interviewerAudioRef.current;
    if (interviewerAudio) {
      interviewerAudio.onended = null;
      interviewerAudio.pause();
      interviewerAudioRef.current = null;
    }
    cancelledRecorderRef.current = cancelled ? recorderRef.current : null;
    // Bump BEFORE stopping, for a recorder that has no onstop installed yet.
    recordingGenerationRef.current += 1;
    // Cancelled captures still settle their ordered slots as no-ops, so the
    // queue keeps advancing without applying their transcript.
    bridgeRetargetRef.current = null;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder && recorder.state === "recording") {
      try {
        recorder.stop();
      } catch {
        // start() threw after allocating the recorder: tracks are released below.
      }
    }
    if (streamModeRef.current) {
      const id = streamIdRef.current;
      void (streamRef.current as (MediaStream & { __stopRelay?: () => Promise<void> }) | null)?.__stopRelay?.();
      // Ask the server to finalize before closing SSE; the provider's last
      // transcript may still be in flight. End/unmount use immediate teardown
      // rather than the mic-off grace wait.
      if (id) {
        void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
      }
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      streamModeRef.current = false;
      streamIdRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => stopCaptureTrack(track));
    streamRef.current = null;
  }, [stopCaptureTrack, token]);

  /** Overlay dialog behaviour is shared with the WebRTC room. */
  useOverlayFocusTrap(overlayOpen, overlayRef, () => setOverlayOpen(false));

  // End and unmount both cancel capture: a recording must never post a turn
  // after the interview has ended or the component has gone away.
  useEffect(() => {
    endedRef.current = ended;
    if (!ended) return;
    releaseRecording(true);
  }, [ended, releaseRecording]);

  useEffect(() => {
    roomMountedRef.current = true;
    return () => {
      roomMountedRef.current = false;
      releaseRecording(true);
    };
  }, [releaseRecording]);

  useEffect(() => {
    let active = true;
    const loadGeneration = appliedTurnsRef.current;
    const load = async () => {
      try {
        const response = await fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`, { cache: "no-store" });
        if (!response.ok || !active || appliedTurnsRef.current !== loadGeneration) return;
        const data = (await response.json()) as { messages: TranscriptEntry[] };
        messagesRef.current = data.messages;
        setMessages(data.messages);

        // The interviewer speaks first. The opening turn is generated by the
        // server (idempotently) when the transcript is still empty, so the
        // candidate never has to type or speak first.
        if (
          data.messages.length === 0 &&
          !openingRequestedRef.current &&
          !endedRef.current
        ) {
          openingRequestedRef.current = true;
          const opening = await fetch(
            `/api/v1/interviews/invitations/${encodeURIComponent(token)}/opening`,
            { method: "POST" },
          );
          if (!active) return;
          if (opening.ok && appliedTurnsRef.current === loadGeneration) {
            const body = (await opening.json()) as TurnBody;
            applyTurnResult(body);
          } else if (!opening.ok) {
            const body = (await opening.json().catch(() => null)) as
              | { error?: { message?: string } }
              | null;
            setError(
              body?.error?.message ??
                "The interviewer could not start. Type your answer to begin.",
            );
          }
        }
      } catch {
        // The next turn will retry; the room remains usable.
      }
    };
    void load();
    return () => { active = false; };
    // applyTurnResult is stable for this one-shot load; the opening path is
    // guarded by openingRequestedRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  /** Retains one key per typed answer so retries deduplicate server-side. */
  function idempotencyKeyFor(contentText: string): string {
    const pending = pendingKeyRef.current;
    const key = pending?.text === contentText ? pending.key : crypto.randomUUID();
    pendingKeyRef.current = { text: contentText, key };
    return key;
  }

  /** Every spoken answer gets its own key. Only an explicit retry — which
   *  passes its stored key back — reuses it, so two different answers with the
   *  same transcript are still two distinct turns server-side. */
  function newVoiceKey(): string {
    return crypto.randomUUID();
  }

  /** Marks the room closed synchronously so in-flight requests stop applying. */
  function markEnded() {
    endedRef.current = true;
    setEnded(true);
  }

  /** Reserves a place in capture-order POST sequencing. Call wait() before the
   *  turn fetch and release() in finally so a failed or stale answer still lets
   *  later captures through. */
  function capturePostGate() {
    const prior = turnPostChainRef.current;
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    // The next gate waits for BOTH its predecessor's whole chain and its own
    // release. A silent/cancelled window releases its own gate without a POST;
    // linking the predecessor too stops a later answer from overtaking an
    // earlier window that is still transcribing.
    turnPostChainRef.current = Promise.all([prior, current]).then(() => {});
    return { wait: () => prior, release };
  }

  /**
   * Barge-in: the candidate's voice always wins. Stop the streamed or unary
   * interviewer audio immediately and return the room to listening. The
   * in-flight reply remains in the transcript; only its voice is cut.
   */
  function interruptInterviewer() {
    playbackTokenRef.current += 1;
    stopStreamingAudio();
    const audio = interviewerAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.pause();
      interviewerAudioRef.current = null;
    }
    setState((current) => (current === "speaking" ? "listening" : current));
  }

  /** Streams the persisted interviewer message for providers that support it. */
  async function playInterviewerAudio(sequenceNumber: number) {
    interruptInterviewer();
    const playbackToken = ++playbackTokenRef.current;
    try {
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/tts/stream`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sequenceNumber }),
        },
      );
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !response.body || !contentType.startsWith("audio/L16")) return;
      if (endedRef.current || playbackToken !== playbackTokenRef.current) return;
      setState("speaking");
      await playPcmStream(response.body);
      if (!endedRef.current && playbackToken === playbackTokenRef.current) {
        setState("listening");
      }
    } catch {
      // Text remains visible; the voice is a per-turn enhancement.
    }
  }

  /** Applies a turn result to the transcript, playback and lifecycle.
   *  State transitions belong to the caller that owns the request. */
  function applyTurnResult(body: TurnBody): boolean {
    appliedTurnsRef.current += 1;
    setLiveCaption("");
    messagesRef.current = body.messages ?? [];
    setMessages(body.messages ?? []);
    draftRevisionRef.current += 1;
    // A reply is applied once; the caller clears the key that owns it so a
    // failed typed/voice retry keeps its own independent key.
    // Replace any previous interviewer voice before playing this reply.
    interruptInterviewer();
    const playbackToken = ++playbackTokenRef.current;
    if (body.audioBase64) {
      try {
        // Use the format the synthesis wire actually returned; the fallback
        // keeps older responses (which had no mime field) playing unchanged.
        const mimeType = body.audioMimeType ?? "audio/mpeg";
        const audio = new Audio(`data:${mimeType};base64,${body.audioBase64}`);
        interviewerAudioRef.current = audio;
        // Only this reply's callbacks may change the speaking state; a newer
        // answer or a late-finishing older audio element is ignored (PR #13).
        audio.onended = () => {
          if (playbackTokenRef.current !== playbackToken || endedRef.current) return;
          if (interviewerAudioRef.current === audio) interviewerAudioRef.current = null;
          setState((current) => (current === "speaking" ? "listening" : current));
        };
        // Autoplay can be rejected asynchronously: stay "listening" until the
        // browser confirms playback actually started (PR #14 voice path).
        void audio.play().then(() => {
          if (playbackTokenRef.current === playbackToken && !endedRef.current) setState("speaking");
        }).catch(() => undefined);
      } catch {
        // Autoplay blocked — the transcript reply is still visible.
      }
    } else {
      // Fish voice is deferred by the turn route so the text can land first.
      const interviewer = [...(body.messages ?? [])]
        .reverse()
        .find((message) => message.speakerType === "interviewer");
      if (interviewer) void playInterviewerAudio(interviewer.sequenceNumber);
    }
    if (body.endCall) {
      interruptInterviewer();
      releaseRecording(true);
      markEnded();
    }
    return true;
  }
  // The ordered queue calls through a ref so it always uses the latest render's
  // apply logic rather than the closure it was first created with.
  applyTurnResultRef.current = applyTurnResult;

  /** Applies turn results in capture order. A slow later reply cannot
   *  overwrite the transcript of an earlier one. Generation-scoped captures
   *  rejected before their POST are skipped; already-submitted results carry a
   *  null generation and survive a mic restart until the room closes. */
  function applyOrderedTurn(sequence: number, result: TurnResult<TurnBody>) {
    // Cancelled/failed slots settle as no-ops but still advance the queue.
    turnOrderRef.current.settle(sequence, result);
  }

  /** Adds a live-answer delivery failure to the retryable state. */
  function keepLiveAnswerForRetry(contentText: string, key: string, generation: number, message: string) {
    setVoiceNotice(message);
    const history = messagesRef.current;
    setLiveRetries((current) => current.some((item) => item.key === key)
      ? current
      : [...current, {
          text: contentText,
          key,
          generation,
          unitId: latestUnitId(history),
          lastSequence: history[history.length - 1]?.sequenceNumber ?? 0,
        }]);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const contentText = draft.trim();
    if (!contentText || state === "thinking") return;
    unlockAudio();
    setError(null);
    typedRequestPendingRef.current = true;
    setState("thinking");
    const idempotencyKey = idempotencyKeyFor(contentText);
    // Typed turns share the capture-order queue and POST ordering with voice
    // turns so an earlier pending answer is never evaluated after this one.
    const sequence = turnOrderRef.current.issue();
    const gate = capturePostGate();
    try {
      await gate.wait();
      if (endedRef.current || !roomMountedRef.current) {
        // A preceding voice turn may have ended the room (or the component may
        // have unmounted) while this answer waited for its POST slot. Settle the
        // slot without sending; finally still releases the gate for successors.
        applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(null));
        return;
      }
      const response = await fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contentText, idempotencyKey }),
      });
      const body = (await response.json()) as TurnBody;
      if (!response.ok) {
        // The draft and its key are preserved so the candidate can retry the
        // exact same answer (the server deduplicates it).
        setError(body.error?.message ?? "The interviewer could not respond.");
        applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(null));
        setState("listening");
        return;
      }
      draftRevisionRef.current += 1;
      // The typed operation succeeded: its retry key is no longer needed.
      // Route through the capture-order queue so a pending voice answer cannot
      // be overwritten by this later reply (PR #13); applyTurnResult runs as
      // the queue consumer, keeping idempotency and lifecycle handling shared.
      pendingKeyRef.current = null;
      setDraft("");
      applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(body));
      setState("listening");
    } catch {
      setError("The request could not reach the server.");
      applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(null));
      setState("listening");
    } finally {
      gate.release();
      // Only THIS request releases the typed-form lock; a concurrent voice
      // turn cannot unlock the form while the typed answer is still pending.
      typedRequestPendingRef.current = false;
    }
  }

  /**
   * Continuous transcription: while the microphone is on, audio windows are
   * transcribed by the configured speech-recognition provider and recognised
   * speech becomes a candidate turn. Silence is ignored. A window that
   * resolves after its mic session was cancelled is discarded.
   */
  async function submitWindow(blob: Blob, recorderMime: string) {
    const generation = recordingGenerationRef.current;
    // Sequence at capture time: responses are applied in this order, not in
    // the order the provider answers them.
    const sequence = turnOrderRef.current.issue();
    // Reserve a POST slot now (capture order) even though ASR runs concurrently.
    const gate = capturePostGate();
    const isCurrent = () => generation === recordingGenerationRef.current && !endedRef.current;
    // A cancelled window still settles its ordered slot as a no-op. Before its
    // POST the slot is generation-scoped; after the POST only room close may
    // discard it, so it settles as room-lifetime state.
    const settleCaptured = () => applyOrderedTurn(sequence, capturedTurnResult<TurnBody>(generation, null));
    const settleSubmitted = () => applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(null));
    // Kept outside try so a transport failure can retain the recognized answer
    // and the exact key it was submitted with.
    let contentText: string | null = null;
    let idempotencyKey: string | null = null;
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      const asr = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/transcribe`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audioBase64: btoa(binary),
            mimeType: (recorderMime || blob.type || "audio/webm").split(";")[0],
          }),
        },
      );
      if (!isCurrent()) { settleCaptured(); return; }
      const asrBody = (await asr.json().catch(() => null)) as { text?: string; error?: { message: string } } | null;
      if (!isCurrent()) { settleCaptured(); return; }
      // A provider failure is not silence: surface it instead of dropping it.
      if (!asr.ok) {
        setVoiceNotice(asrBody?.error?.message ?? "Transcription failed. Check your connection and try again.");
        settleCaptured();
        return;
      }
      if (!asrBody?.text?.trim()) {
        settleCaptured(); // silence is normal between turns
        return;
      }
      contentText = asrBody.text.trim();
      // Earlier captures must reach the server first so each answer is stored
      // and evaluated under the question it actually answers.
      await gate.wait();
      if (!isCurrent()) { settleCaptured(); return; }
      idempotencyKey = newVoiceKey();
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contentText, idempotencyKey }),
        },
      );
      // This answer was already submitted: a mic restart must not discard its
      // response. Only the room closing may do that.
      if (endedRef.current) { settleSubmitted(); return; }
      const body = (await response.json().catch(() => null)) as TurnBody | null;
      if (endedRef.current) { settleSubmitted(); return; }
      if (!response.ok || !body) {
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          body?.error?.message ?? "The interview could not process that answer.",
        );
        settleSubmitted();
        return;
      }
      applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(body));
    } catch {
      if (endedRef.current) { settleSubmitted(); return; }
      if (contentText && idempotencyKey) {
        // HTTP/transport failure after recognition: retain the answer and its
        // original key so an explicit retry replays a possibly-saved turn.
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          "The answer could not be sent. Check your connection and retry.",
        );
        settleSubmitted();
      } else {
        setVoiceNotice("Transcription failed. Check your connection and try turning the microphone on again.");
        settleCaptured();
      }
    } finally {
      gate.release();
    }
  }

  /** Mirror a mute-intent change into both render state and the live tracks. */
  function setMuteIntent(next: boolean) {
    mutedRef.current = next;
    setMuted(next);
    streamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
  }

  /** Flip the mute intent (PR #13), keeping the ref authoritative. */
  function toggleMute() {
    setMuteIntent(!mutedRef.current);
  }


  /** Feed a live-transcription result into the interview as a candidate turn. */
  async function submitLiveTranscript(text: string, generation: number, retryKey?: string) {
    const contentText = text.trim();
    if (!contentText || endedRef.current) return;
    // An explicit retry is a fresh, user-initiated submission, not a stale
    // capture; only a room close blocks it. New transcripts still reject a
    // mic session that has since been replaced before they POST.
    const isRetry = retryKey !== undefined;
    if (!isRetry && generation !== recordingGenerationRef.current) return;
    // A retry replays the exact key of the answer it is retrying.
    const idempotencyKey = retryKey ?? newVoiceKey();
    // A retry is a new submission: it takes a new capture-order slot. Its
    // result, like a typed turn's, is room-lifetime state and must not be
    // dropped by a mic restart that happened after the answer was submitted.
    const settleSubmitted = () => applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(null));
    const settleCaptured = () => applyOrderedTurn(sequence, capturedTurnResult<TurnBody>(generation, null));
    const sequence = turnOrderRef.current.issue();
    const gate = capturePostGate();
    try {
      await gate.wait();
      if (endedRef.current) { settleSubmitted(); return; }
      // Only a new transcript can be stale; an explicit retry is user-initiated.
      if (!isRetry && generation !== recordingGenerationRef.current) {
        settleCaptured();
        return;
      }
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contentText, idempotencyKey }),
        },
      );
      // This answer was already submitted: a mic restart during the fetch must
      // not throw away its response. Only a closed room may discard it.
      if (endedRef.current) { settleSubmitted(); return; }
      const body = (await response.json().catch(() => null)) as TurnBody | null;
      if (endedRef.current) { settleSubmitted(); return; }
      if (!response.ok || !body) {
        // Keep the recognised answer and its key: the server may have rolled
        // the candidate back, so replaying the same key is safe.
        setLiveCaption("");
        keepLiveAnswerForRetry(
          contentText,
          idempotencyKey,
          generation,
          body?.error?.message ?? "The interviewer could not accept that answer.",
        );
        settleSubmitted();
        return;
      }
      setLiveRetries((current) => current.filter((item) => item.key !== idempotencyKey));
      applyOrderedTurn(sequence, submittedTurnResult<TurnBody>(body));
    } catch {
      if (endedRef.current) { settleSubmitted(); return; }
      setLiveCaption("");
      keepLiveAnswerForRetry(
        contentText,
        idempotencyKey,
        generation,
        "The answer could not be sent. Check your connection and retry.",
      );
      settleSubmitted();
    } finally {
      gate.release();
    }
  }

  /** Open the server-side Gemini Live transcription bridge for this mic session. */
  async function openLiveBridge(): Promise<BridgeOpenResult> {
    const generation = recordingGenerationRef.current;
    const es = new EventSource(
      `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream`,
    );
    eventSourceRef.current = es;
    bridgeErrorRef.current = null;
    return await new Promise<BridgeOpenResult>((resolve) => {
      let ready = false;
      let settled = false;
      // Before `ready` a failure closes the bridge so the caller can retry the
      // SAME provider. After `ready` the EventSource stays open so it can
      // reconnect — closing it would strand a live bridge with no transcript.
      const detach = () => {
        if (pendingBridgeRef.current?.es === es) pendingBridgeRef.current = null;
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        es.onmessage = null;
        es.onerror = null;
        es.close();
      };
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detach();
        bridgeErrorRef.current = message;
        resolve("failed");
      };
      // Cancel an opening handshake on mic-off. This is a distinct outcome:
      // callers abandon the acquired tracks without surfacing a bridge-failure
      // notice and, critically, without starting a PCM relay.
      pendingBridgeRef.current = {
        es,
        cancel: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          detach();
          resolve("cancelled");
        },
      };
      const timer = setTimeout(
        () => fail("Live transcription did not start. Check your connection and try again."),
        12000,
      );
      es.onmessage = (event) => {
        if (generation !== recordingGenerationRef.current || ended) {
          fail("Live transcription was cancelled.");
          return;
        }
        const data = JSON.parse(event.data) as { type: string; streamId?: string; text?: string; message?: string };
        if (data.type === "ready" && data.streamId) {
          if (ready) {
            // The bridge reconnected: retarget queued PCM posts and release the
            // superseded server stream instead of posting into a closed one.
            const previous = streamIdRef.current;
            streamIdRef.current = data.streamId;
            bridgeRetargetRef.current?.(data.streamId);
            if (previous && previous !== data.streamId) {
              void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(previous)}`, { method: "DELETE" }).catch(() => undefined);
            }
            return;
          }
          ready = true;
          settled = true;
          if (pendingBridgeRef.current?.es === es) pendingBridgeRef.current = null;
          streamIdRef.current = data.streamId;
          streamModeRef.current = true;
          clearTimeout(timer);
          // Keep the bridge open: it must keep delivering transcripts.
          resolve("opened");
        } else if (data.type === "partial" && data.text) {
          // Barge-in: the candidate started speaking. The interviewer yields
          // immediately and listens while the semantic gate decides whether
          // this is a complete answer.
          interruptInterviewer();
          setLiveCaption(data.text);
        } else if (data.type === "transcript" && data.text) {
          interruptInterviewer();
          setLiveCaption(data.text);
          void submitLiveTranscript(data.text, generation);
        } else if (data.type === "error") {
          const message = data.message ?? "Live transcription failed.";
          if (!ready) fail(message);
          else setVoiceNotice(message);
        }
      };
      es.onerror = () => {
        if (!ready) fail("Live transcription connection failed. Check your connection and try again.");
        else setVoiceNotice("Live transcription connection lost. Reconnecting…");
      };
    });
  }

  /** Capture 16 kHz 16-bit mono PCM from the live microphone stream. */
  function startPcmRelay(stream: MediaStream, onPcm: (base64: string) => void) {
    const ctx = new AudioContext({ sampleRate: 16000 });
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (event) => {
      if (ended) return;
      const input = event.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        pcm[i] = Math.max(-1, Math.min(1, input[i])) * 32767;
      }
      const bytes = new Uint8Array(pcm.buffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      onPcm(btoa(binary));
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    return () => {
      processor.disconnect();
      source.disconnect();
      void ctx.close();
    };
  }

  async function startMic() {
    const customMode = interview.runtimeMode === "custom";
    // One microphone request at a time: a second activation while the first is
    // pending is ignored instead of acquiring a second stream (and leaking it).
    if (acquisitionPendingRef.current || recorderRef.current?.state === "recording" || ended) return;
    setVoiceNotice(null);
    // Unresolved retries belong to the candidate, not the mic session: a mic
    // restart must not erase their text or idempotency keys. They are removed
    // only when the candidate retries them or a submission with their key
    // succeeds.
    batchLoopRef.current = null;
    acquisitionPendingRef.current = true;
    // Explicit mic-on intent; a Mute click during acquisition overwrites it.
    mutedRef.current = false;
    const generation = ++recordingGenerationRef.current;
    bridgeRetargetRef.current = null;
    try {
      // Normally prefetched on mount. Only a slow first load still needs a
      // request here — getUserMedia stays as close to the tap as possible so
      // mobile browsers still show the permission prompt.
      let mode = asrModeRef.current;
      if (!mode) {
        const configResponse = await fetch(
          `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/config`,
        );
        if (generation !== recordingGenerationRef.current || ended) return;
        // Never acquire the microphone when no ASR provider is configured: the
        // failure must be shown while typed answers remain available.
        if (!configResponse.ok) {
          const configBody = (await configResponse.json().catch(() => null)) as { error?: { message?: string } } | null;
          setVoiceNotice(
            customMode
              ? configBody?.error?.message ?? ASR_SETUP_REQUIRED
              : configBody?.error?.message ?? "Speech-to-text is not configured. You can type your answer instead.",
          );
          // Reset the rendered mute state too: startMic() set the mic-on intent
          // before this failure, so the UI must not show an enabled microphone.
          setMuteIntent(true);
          return;
        }
        const config = (await configResponse.json().catch(() => null)) as { mode?: string } | null;
        if (config?.mode !== "stream" && config?.mode !== "batch") {
          setVoiceNotice(
            customMode
              ? ASR_UNAVAILABLE
              : "Speech-to-text is not available. You can type your answer instead.",
          );
          setMuteIntent(true);
          return;
        }
        mode = config.mode;
        if (generation !== recordingGenerationRef.current || ended) return;
      }
      // A Mute click while ASR config was pending is newer than this
      // activation: do not acquire the microphone after mic-off.
      if (mutedRef.current) return;

      // Prefer the microphone chosen in the waiting room (seeded into micIdRef
      // after mount); "ideal" falls back to the browser default when that
      // device is missing or no longer available.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: micIdRef.current ? { deviceId: { ideal: micIdRef.current } } : true,
      });
      if (generation !== recordingGenerationRef.current || ended) {
        // The room ended/unmounted or a newer activation started while the
        // permission prompt was open: release every track.
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        return;
      }
      // A Mute click while the permission prompt was pending wins over this
      // activation: release every returned track BEFORE the mode branch, so
      // neither a live bridge nor a batch recorder can start for a muted room.
      if (abandonAcquiredStream({ muted: mutedRef.current, bridge: null })) {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        return;
      }
      // Keep the track-enabled intent for the unmuted case: the ref is read
      // after the last await, so a newer mute click is still honoured.
      const trackEnabled = acquisitionTrackEnabled(() => mutedRef.current);
      stream.getAudioTracks().forEach((track) => { track.enabled = trackEnabled; });
      streamRef.current = stream;

      if (mode === "stream") {
        const bridge = await openLiveBridge();
        if (abandonAcquiredStream({ bridge })) {
          // Mic-off cancelled the handshake: stop the acquired tracks and clear
          // this stream, then return BEFORE starting any relay. A relay started
          // with a stale stream id can never be stopped by a later teardown.
          // Cancellation is not a bridge failure, so no notice is surfaced.
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        if (bridge === "failed") {
          // A bridge failure must stay on the configured streaming provider:
          // never silently switch to batch transcription. The mic is released
          // and the failure is surfaced for an explicit retry.
          setVoiceNotice(bridgeErrorRef.current ?? "Live transcription could not start. You can type your answer instead.");
          // The mode is prefetched on mount; a failed bridge means the owner's
          // ASR configuration may have changed since. Force the next activation
          // to re-read /asr/config instead of retrying a stale mode forever.
          asrModeRef.current = null;
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          setMuteIntent(true);
          return;
        }
        if (generation !== recordingGenerationRef.current || ended) {
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        // Capture this bridge's id once and serialize PCM posts per stream:
        // each window is sent only after the previous one completes, so the
        // server's arrival order matches capture order. An older bridge can
        // never have its windows retargeted to a newer stream id, except by an
        // explicit reconnect of this same bridge.
        let activeId = streamIdRef.current;
        if (!activeId) {
          stream.getTracks().forEach((track) => stopCaptureTrack(track));
          if (streamRef.current === stream) streamRef.current = null;
          return;
        }
        const retarget = (newId: string) => { activeId = newId; };
        bridgeRetargetRef.current = retarget;
        let relayStopped = false;
        let pcmChain: Promise<unknown> = Promise.resolve();
        const stopRelay = startPcmRelay(stream, (base64) => {
          if (relayStopped) return;
          pcmChain = pcmChain.then(() => {
            // Queued windows must still drain after a mute click so the final
            // audio reaches the provider before DELETE finalizes the stream.
            // The stream id travels in the URL so the server can key this
            // window's arrival rank before reading the PCM body.
            const streamId = activeId;
            if (!streamId) return; // no bridge to receive this window
            return fetch(
              `/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(streamId)}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ streamId, audioBase64: base64 }),
              },
            ).catch(() => undefined);
          }).catch(() => undefined);
        });
        (stream as MediaStream & { __stopRelay?: () => Promise<void> }).__stopRelay = async () => {
          relayStopped = true;
          if (bridgeRetargetRef.current === retarget) bridgeRetargetRef.current = null;
          stopRelay();
          // Wait for already-queued PCM posts, but accept no new audio.
          await pcmChain;
        };
        if (mutedRef.current) {
          // A Mute click arrived while the bridge was opening: honour it.
          void finalizeLiveBridge();
          return;
        }
        streamModeRef.current = true;
        setMuteIntent(false);
        return;
      }
      // A generation change or end/unmount must not resume batch acquisition.
      if (generation !== recordingGenerationRef.current || ended) {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === stream) streamRef.current = null;
        return;
      }

      // Each window is a complete recording: stop the recorder at the boundary,
      // submit the finished file, then restart on the same stream. Timeslice
      // blobs are not guaranteed to be independently decodable.
      let pending: Blob[] = [];
      let finished = false;
      let forceCancel = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const releaseStream = () => {
        stream.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === stream) streamRef.current = null;
      };
      const flushPending = (mimeType: string) => {
        if (pending.length === 0) return;
        const mime = mimeType || "audio/webm";
        const window = new Blob(pending, { type: mime });
        pending = [];
        void submitWindow(window, mime);
      };
      const stopLoop = (finalFlush: boolean) => {
        if (finished) return;
        finished = true;
        forceCancel = !finalFlush;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        batchLoopRef.current = null;
        const recorder = recorderRef.current;
        if (recorder && recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            // Already stopped while the tracks were released.
          }
        } else {
          releaseStream();
        }
      };
      const scheduleNext = () => {
        if (finished || generation !== recordingGenerationRef.current || ended) return;
        timer = setTimeout(() => {
          timer = null;
          const recorder = recorderRef.current;
          if (recorder && recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              // A mic-off/end already stopped it.
            }
          }
        }, 4000);
      };
      const createRecorder = (): MediaRecorder => {
        const recorder = new MediaRecorder(stream);
        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) pending.push(event.data);
        };
        recorder.onstop = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          const cancel = forceCancel || generation !== recordingGenerationRef.current
            || ended || cancelledRecorderRef.current === recorder;
          if (cancelledRecorderRef.current === recorder) cancelledRecorderRef.current = null;
          if (!cancel) flushPending(recorder.mimeType);
          if (recorderRef.current === recorder) recorderRef.current = null;
          if (cancel || finished) {
            releaseStream();
            return;
          }
          try {
            const next = createRecorder();
            recorderRef.current = next;
            next.start();
            scheduleNext();
          } catch {
            // Recorder could not be recreated; do not keep the mic live.
            releaseStream();
          }
        };
        return recorder;
      };
      batchLoopRef.current = { stop: stopLoop };
      try {
        const recorder = createRecorder();
        recorderRef.current = recorder;
        recorder.start();
        scheduleNext();
      } catch (error) {
        batchLoopRef.current = null;
        releaseStream();
        throw error;
      }
      // A Mute click during recorder setup wins over this activation.
      if (!mutedRef.current) setMuted(false);
      else batchLoopRef.current?.stop(false);
    } catch {
      // A failure anywhere after acquisition (including PCM relay setup) must
      // tear down the bridge and the tracks, not merely show a notice.
      const stream = streamRef.current;
      void (stream as (MediaStream & { __stopRelay?: () => Promise<void> }) | null)?.__stopRelay?.();
      if (streamModeRef.current) {
        const id = streamIdRef.current;
        if (id) {
          void fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined);
        }
        eventSourceRef.current?.close();
        eventSourceRef.current = null;
        streamModeRef.current = false;
        streamIdRef.current = null;
        bridgeRetargetRef.current = null;
      }
      stream?.getTracks().forEach((track) => stopCaptureTrack(track));
      streamRef.current = null;
      setMuted(true);
      mutedRef.current = true;
      setVoiceNotice("Microphone access was not granted. You can type your answer instead.");
    } finally {
      acquisitionPendingRef.current = false;
    }
  }

  // Apply the waiting-room choice after mount (sessionStorage is browser-only,
  // so reading it during render would break SSR hydration). A stored "mic on"
  // is the candidate's join decision and starts capture; the LiveKit room
  // already honours the same preference. A direct room link has no stored
  // choice, so it keeps the microphone off until the candidate turns it on.
  // Declared after startMic so the callback never reads an early binding.
  useEffect(() => {
    const preferences = readStoredDevicePreferences();
    micIdRef.current = preferences?.micId ?? null;
    if (!preferences || preferences.muted) return;
    // Deferred one task: starting the microphone settles UI state, and the
    // timer also lets the cleanup cancel a start whose room already unmounted.
    const timer = setTimeout(() => { void startMic(); }, 0);
    return () => clearTimeout(timer);
    // Mount-only: a dependency on startMic would re-run this on every render
    // and open a second capture for the same session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Mic-off on the live bridge: stop capture, but keep SSE open while DELETE
   * finalizes so the provider's last transcript can still reach the UI. The
   * server ends the stream on its terminal event; a bounded wait covers a
   * provider that never reports completion.
   */
  async function finalizeLiveBridge() {
    const id = streamIdRef.current;
    const es = eventSourceRef.current;
    const stream = streamRef.current;
    const retarget = bridgeRetargetRef.current;
    // Stop generating PCM but let queued posts reach the server before DELETE
    // finalizes the stream; a stalled relay cannot block mic-off indefinitely.
    await withDeadline(
      (stream as (MediaStream & { __stopRelay?: () => Promise<void> }) | null)?.__stopRelay?.(),
      2500,
    );
    // A mic-on during the waits may have installed a newer bridge. Clear only
    // state that still belongs to the bridge being finalized, so toggleMic can
    // still finalize the newer one; DELETE/SSE below use this bridge's saved
    // id and object regardless of what replaced it.
    if (streamIdRef.current === id) {
      streamModeRef.current = false;
      streamIdRef.current = null;
    }
    if (bridgeRetargetRef.current === retarget) bridgeRetargetRef.current = null;
    if (id) {
      await withDeadline(
        fetch(`/api/v1/interviews/invitations/${encodeURIComponent(token)}/asr/stream?streamId=${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => undefined),
        2500,
      );
    }
    if (es) {
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          es.removeEventListener("error", finish);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 2500);
        es.addEventListener("error", finish);
      });
    }
    es?.close();
    if (eventSourceRef.current === es) eventSourceRef.current = null;
    // Stop and clear only this capture; a mic-on during the finalize wait may
    // already have installed a newer stream.
    stream?.getTracks().forEach((track) => stopCaptureTrack(track));
    if (streamRef.current === stream) streamRef.current = null;
  }

  function toggleMic() {
    unlockAudio();
    if (!muted) {
      // Explicit mic-off intent: the ref stays authoritative while the bridge
      // drains and the tracks are released asynchronously.
      mutedRef.current = true;
      setMuted(true);
      // An opening handshake is never allowed to linger on mic-off: cancel it
      // and release the tracks startMic already acquired, regardless of an
      // earlier bridge's stream mode or a stale recorder. Otherwise the 12s
      // "ready" wait would keep acquisitionPendingRef stuck after a Mute click.
      const pending = pendingBridgeRef.current;
      if (pending) {
        pending.cancel();
        const acquired = streamRef.current;
        acquired?.getTracks().forEach((track) => stopCaptureTrack(track));
        if (streamRef.current === acquired) streamRef.current = null;
      }
      if (streamModeRef.current) {
        // An earlier, already-open bridge still drains so its final transcript
        // can reach the UI before DELETE finalizes the stream.
        void finalizeLiveBridge();
      } else if (batchLoopRef.current) {
        // onstop flushes the final complete window before releasing the tracks.
        batchLoopRef.current.stop(true);
      } else if (recorderRef.current) {
        recorderRef.current.stop();
      }
      streamRef.current?.getAudioTracks().forEach((track) => { track.enabled = false; });
      setMuteIntent(true);
      return;
    }
    // Record the explicit mic-on intent in both ref and render state before the
    // async acquisition, so a Mute click during getUserMedia is observed by
    // acquisitionTrackEnabled above; startMic re-checks it after every await.
    toggleMute();
    void startMic();
  }

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">Mock Interview for {interview.jobRole}</h1>
          <p className="text-xs text-ink-muted">{interview.categoryNameSnapshot} · {evaluationModeLabel(interview.evaluationMode)} mode</p>
        </div>
        <button type="button" onClick={() => setOverlayOpen((open) => !open)} className="btn-ghost">
          {overlayOpen ? <X className="h-4 w-4" aria-hidden /> : <MessageSquare className="h-4 w-4" aria-hidden />}
          {overlayOpen ? "Hide live transcription" : "View live transcription"}
        </button>
      </header>

      {/*
       * Profile / video frames. A frame shows ONLY the participant's picture
       * (avatar here; a local camera preview would sit in the same slot).
       * Speaker state is conveyed by a quiet ring, never by text. Transcripts,
       * statuses and controls live in their own surfaces: the conversation
       * overlay and the answer bar below.
       */}
      <VoiceRoomPanels
        isAgentSpeaking={state === "speaking"}
        isUserSpeaking={false}
        muted={muted}
        transcriptLines={[
          ...messages.map((message) => ({
            speaker: message.speakerType === "candidate" ? "You" : "Interviewer",
            text: message.contentText,
          })),
          ...(liveCaption.trim()
            ? [{ speaker: "You", text: liveCaption.trim() }]
            : []),
        ].slice(-2)}
        onToggleMute={toggleMic}
        showMicControl={false}
        agentTitle="AI Interviewer"
        agentState={state === "speaking" ? "Speaking" : state === "thinking" ? "Thinking" : "Listening"}
      />

      {ended ? (
        <div className="rounded-2xl border border-emerald-400/40 bg-surface p-5 text-sm text-ink">
          The interview has ended. Your transcript has been saved.
        </div>
      ) : (
        <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-2">
          <button
            type="button"
            onClick={toggleMic}
            aria-label={muted ? "Turn on microphone" : "Turn off microphone"}
            aria-pressed={!muted}
            className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400 ${
              muted
                ? "border-line bg-raised text-ink-soft hover:border-ink-muted"
                : "border-emerald-400/60 bg-emerald-400/15 text-emerald-300"
            }`}>
            {muted ? <Mic className="h-4 w-4" aria-hidden /> : <MicOff className="h-4 w-4" aria-hidden />}
          </button>
          <form onSubmit={(event) => void send(event)} className="flex min-w-0 flex-1 items-center gap-2">
            <input
              value={draft}
              onChange={(event) => {
                // A candidate edit invalidates any in-flight transcription
                // result and the typed retry key for the previous draft.
                draftRevisionRef.current += 1;
                pendingKeyRef.current = null;
                setDraft(event.target.value);
              }}
              className="h-11 min-w-0 flex-1 rounded-full border border-line bg-raised px-5 text-sm text-ink outline-none placeholder:text-ink-muted focus:border-emerald-400/70"
              placeholder="Or type your answer…"
              maxLength={5000}
              aria-label="Your interview answer"
              disabled={state === "thinking"}
            />
            <button type="submit" disabled={!draft.trim() || state === "thinking"} className="btn-primary">
              {state === "thinking" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Send className="h-4 w-4" aria-hidden />}
              Send
            </button>
          </form>
        </div>
      )}
      {!ended ? (
        <div className="flex justify-center">
          <EndInterviewButton
            token={token}
            feedbackHref={`/dashboard/interview/${interview.sessionId}/feedback`}
            onEnded={() => {
              markEnded();
              setOverlayOpen(false);
            }}
          />
        </div>
      ) : null}
      {voiceNotice ? <p className="text-sm text-amber-300" role="status">{voiceNotice}</p> : null}
      {!ended ? liveRetries.map((retry) => (
        <button
          key={retry.key}
          type="button"
          className="btn-ghost self-center"
          onClick={() => {
            // The retry must stay in the assessment unit its answer belonged
            // to. A later unit in the transcript means the original unit was
            // closed, so a POST would append this answer to a newer question.
            const movedOn = messages.some(
              (message) => message.sequenceNumber > retry.lastSequence
                && Boolean(message.assessmentUnitId)
                && message.assessmentUnitId !== retry.unitId,
            );
            setLiveRetries((current) => current.filter((item) => item.key !== retry.key));
            if (movedOn) {
              setVoiceNotice("That answer can no longer be retried because the interview has moved to a new question.");
              return;
            }
            void submitLiveTranscript(retry.text, retry.generation, retry.key);
          }}
        >
          Retry answer
        </button>
      )) : null}
      {error ? <p className="text-sm text-red-400" role="alert">{error}</p> : null}

      {overlayOpen ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60" role="dialog" aria-modal="true" aria-labelledby="conversation-heading" aria-label="Live transcription">
          <button type="button" aria-label="Close live transcription" onClick={() => setOverlayOpen(false)} className="absolute inset-0 cursor-default" />
          <div
            ref={overlayRef}
            tabIndex={-1}
            className="relative z-10 flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto border-l border-line bg-surface p-5 outline-none"
          >
            <div className="flex items-center justify-between">
              <h2 id="conversation-heading" className="font-display text-lg font-semibold text-ink">Live transcription</h2>
              <button type="button" onClick={() => setOverlayOpen(false)} className="btn-ghost">Close</button>
            </div>
            {messages.length === 0 && !liveCaption.trim() ? (
              <p className="text-sm text-ink-muted">No turns yet. Introduce yourself to begin.</p>
            ) : (
              <>
                {messages.map((message) => (
                  <div key={message.sequenceNumber} className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${message.speakerType === "candidate" ? "self-end bg-emerald-400/15 text-ink" : "self-start bg-raised text-ink-soft"}`}>
                    <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                      {message.speakerType === "candidate" ? "You" : "AI"} · {messageKindLabel(message)}
                    </span>
                    {message.contentText}
                  </div>
                ))}
                {liveCaption.trim() ? (
                  <div className="max-w-[90%] self-end rounded-2xl bg-emerald-400/15 px-4 py-2 text-sm text-ink">
                    <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                      You
                    </span>
                    {liveCaption.trim()}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
