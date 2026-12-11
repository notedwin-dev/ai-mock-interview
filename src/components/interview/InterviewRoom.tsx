"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { EndInterviewButton } from "@/components/interview/EndInterviewButton";
import {
  AudioPlaybackNotice,
  useAudioPlaybackControl,
} from "@/components/interview/conversation/audio-playback";
import { ConversationShell } from "@/components/interview/conversation/ConversationShell";
import {
  useConversationRoom,
  type ConversationRoomView,
} from "@/components/interview/conversation/use-conversation-room";
import { createComposedAdapter } from "@/lib/interview/conversation/adapters/composed";
import { createRealtimeAdapter } from "@/lib/interview/conversation/adapters/realtime";
import { shouldRebuildOnRestore } from "@/lib/interview/conversation/restore-room";
import type { RealtimeHistoryTurn } from "@/lib/interview/conversation/adapters/realtime";
import type { ConversationAdapter } from "@/lib/interview/conversation/contract";
import { interviewerScript } from "@/lib/interview/conversation/script";
import { createInterviewerComposedTransport } from "@/lib/interview/conversation/transports/interviewer-composed";
import { createLiveKitRoom } from "@/lib/interview/conversation/transports/livekit-room";
import { requestEndInterview } from "@/lib/interview/end-interview-client";
import { readStoredDevicePreferences } from "@/lib/interview/device-preferences";
import type { InvitationView } from "@/lib/interview/invitations";
import { evaluationModeLabel } from "@/lib/interview/labels";
import { createInterviewRecording } from "@/lib/interview/recording";
import {
  RECORDING_CONSENT_VERSION,
  RECORDING_RETENTION_HOURS,
} from "@/lib/interview/recording-policy";

/**
 * The room needs a fresh adapter, not a retry of the old one. The hook reports
 * that as its own `rejoinRequired` signal, because an accepted typed answer
 * clears the retry action so it cannot be replayed.
 */

/**
 * The realtime interviewer worker does not handle typed turns, so the page must
 * not offer that action until worker support exists. The shared shell exposes
 * the typed bar on every surface; a page-only view drops the draft changes and
 * the submit, which keeps the control empty and its submit disabled. The
 * adapter is guarded too, so no caller can publish a typed turn by another path.
 */
const TYPED_UNAVAILABLE_MESSAGE =
  "Typed answers are not available in the live interview. Please speak your answer.";

function lockTypedAnswers(view: ConversationRoomView): ConversationRoomView {
  return {
    ...view,
    typedDraft: "",
    setTypedDraft: () => undefined,
    submitTyped: () => undefined,
  };
}

/**
 * The invitation view carries no candidate name. The approved interviewer
 * greeting names the role and evaluation mode instead, so the contract's
 * candidate value is genuinely absent rather than overlooked.
 */
const INTERVIEW_CANDIDATE_NAME: string | null = null;

/**
 * One-click join gate for the realtime room.
 *
 * The shared hook always calls `adapter.start` on mount, so the waiting room's
 * `autoJoin` flag can only keep its old meaning (connect immediately vs wait
 * for a Join click) by holding that start until the candidate asks to join.
 * The gate is created once per adapter attempt, resolves at most once, and is
 * not conversation state; it is carried in a mount-stable state value together
 * with the adapter.
 */
interface StartGate {
  wait(): Promise<void>;
  release(): void;
}

function createStartGate(initiallyOpen: boolean): StartGate {
  let open = initiallyOpen;
  let resolveOpen: (() => void) | null = null;
  const opened = initiallyOpen
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        resolveOpen = resolve;
      });

  return {
    wait: () => opened,
    release: () => {
      if (open) return;
      open = true;
      resolveOpen?.();
      resolveOpen = null;
    },
  };
}

/**
 * Hold the realtime start behind the join gate. Every other method forwards to
 * the adapter unchanged, so this wrapper is a start-timing decorator, not a
 * second adapter implementation. Disposing releases the gate so a pending
 * start cannot outlive the component.
 */
function gateAdapterStart(
  adapter: ConversationAdapter,
  gate: StartGate,
): ConversationAdapter {
  return {
    kind: adapter.kind,
    async start(input) {
      await gate.wait();
      await adapter.start(input);
    },
    commitTurn: (text, source) => adapter.commitTurn(text, source),
    flushSpoken: () => adapter.flushSpoken(),
    setMic: (on) => adapter.setMic(on),
    stopCapture: () => adapter.stopCapture(),
    discardSpoken: () => adapter.discardSpoken(),
    finish: (closing) => adapter.finish(closing),
    subscribe: (listener) => adapter.subscribe(listener),
    dispose: () => {
      gate.release();
      return adapter.dispose();
    },
  };
}

/**
 * Refuse a typed turn before it reaches the realtime adapter. The worker has no
 * typed-answer handler, so publishing one would show a saved answer the
 * interview never used. A rejection keeps the hook's error path honest instead
 * of silently pretending the turn was accepted.
 */
function rejectTypedAnswers(adapter: ConversationAdapter): ConversationAdapter {
  return {
    ...adapter,
    commitTurn(text, source) {
      if (source === "typed") {
        return Promise.reject(new Error(TYPED_UNAVAILABLE_MESSAGE));
      }
      return adapter.commitTurn(text, source);
    },
  };
}

/**
 * How long the room waits for the persisted transcript before starting
 * anyway. The adapter has no hydration deadline of its own, so the page bounds
 * it here; a timeout is treated as "no history", never as an error.
 */
const HISTORY_TIMEOUT_MS = 5_000;

/**
 * Load the turns the server already stored for this invitation, oldest first.
 * The room needs them after a reload or a rejoin, where the adapter is rebuilt
 * and holds no transcript of its own.
 */
async function loadPersistedTurns(
  token: string,
): Promise<readonly RealtimeHistoryTurn[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HISTORY_TIMEOUT_MS);
  try {
    const response = await fetch(
      `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
      { signal: controller.signal, headers: { accept: "application/json" } },
    );
    if (!response.ok) return [];
    const body = (await response.json()) as {
      messages?: readonly {
        speakerType?: string;
        contentText?: string;
        captionItemId?: string | null;
      }[];
    };
    return (body.messages ?? []).flatMap((message) => {
      const speaker = message.speakerType;
      const text = message.contentText;
      if (!text) return [];
      if (speaker !== "interviewer" && speaker !== "candidate") return [];
      return [{ speaker, text, itemId: message.captionItemId ?? null }];
    });
  } catch {
    // A slow or refused history load must not delay or break the room.
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Collects the audio sources for the review recording and keeps them attached
 * to the recorder as it changes. Lives outside render (created once per room)
 * so transport callbacks never read React refs while rendering.
 */
function createRecordingAudioStore() {
  const streams: Record<string, MediaStream | null> = {};
  const detachers: Record<string, () => void> = {};
  const keys: Record<string, string> = {};
  let recorder: ReturnType<typeof createInterviewRecording> | null = null;

  function connect(slot: string) {
    detachers[slot]?.();
    delete detachers[slot];
    const source = streams[slot];
    if (recorder && source) detachers[slot] = recorder.attachAudio(source);
  }

  return {
    setRecorder(next: ReturnType<typeof createInterviewRecording> | null) {
      recorder = next;
      for (const slot of Object.keys(streams)) connect(slot);
    },
    setStream(slot: string, source: MediaStream | null) {
      const key = source
        ? source
            .getTracks()
            .map((track) => track.id)
            .sort()
            .join(",")
        : "";
      if (keys[slot] === key) return;
      keys[slot] = key;
      streams[slot] = source;
      connect(slot);
    },
    clear() {
      for (const detach of Object.values(detachers)) detach();
      for (const slot of Object.keys(detachers)) delete detachers[slot];
      recorder = null;
    },
  };
}

/**
 * Live interview room. Exactly one adapter is chosen from the session's
 * runtime mode and both runtimes then follow the same conversation path:
 * shared adapter contract, shared hook, shared shell, shared copy.
 */
export function InterviewRoom({
  token,
  interview,
  autoJoin = false,
}: {
  token: string;
  interview: InvitationView;
  autoJoin?: boolean;
}) {
  const isPresetRealtime = interview.runtimeMode === "preset_realtime";

  // `attempt` is a connection generation, not conversation state. A realtime
  // rejoin increments it to build a fresh adapter: the realtime adapter's
  // start is once-only, so a distinct connection attempt is a new adapter
  // instance. The hook disposes the previous instance when its identity
  // changes; retrying the old adapter in place cannot reconnect.
  const [attempt, setAttempt] = useState(0);
  const [joinRequested, setJoinRequested] = useState(
    !isPresetRealtime || autoJoin,
  );

  // The waiting room's device choices are read once per mount. They are
  // session preferences, not conversation state, so a rejoin reuses the value
  // captured when the room opened. A direct room link has no stored choice,
  // which means "no consent to start the microphone".
  const [storedDevices] = useState(() => readStoredDevicePreferences());
  const initialMicOn = storedDevices?.muted === false;

  // Audio sources for the candidate's review recording. They arrive from the
  // transport (interviewer playback and microphone capture) or from the
  // realtime room (remote plus local tracks), often after the recorder started.
  const [recordingAudio] = useState(createRecordingAudioStore);

  // Keyed by the only values that select a connection: the runtime, the
  // invitation token and the attempt generation. It must stay identity-stable
  // between those changes because useConversationRoom keys its reset,
  // subscribe and dispose lifecycle on adapter identity. Teardown is the
  // hook's responsibility (its cleanup disposes after a StrictMode-safe
  // microtask), so this page deliberately does not dispose a second time.
  const { gate, adapter, realtimeRoom } = useMemo(() => {
    // The candidate already joined when this is a rejoin attempt, so the new
    // gate starts open instead of showing Join again. On the first mount the
    // joinRequested effect below opens it for autoJoin or a Join click.
    const startGate = createStartGate(!isPresetRealtime || attempt > 0);
    if (!isPresetRealtime) {
      return {
        gate: startGate,
        // The composed transport has no device-id support: it captures from the
        // browser's default input and plays through the default output. Only
        // the microphone on/off preference carries into this room.
        adapter: createComposedAdapter({
          kind: "interviewer",
          candidateName: INTERVIEW_CANDIDATE_NAME,
          // The adapter takes a transport factory so the port is built once,
          // lazily, and only when the room actually starts.
          transport: () =>
          createInterviewerComposedTransport({
            token,
            micDeviceId: storedDevices?.micId ?? null,
            onPlaybackStream: (stream) =>
              recordingAudio.setStream("playback", stream),
            onCaptureStream: (stream) =>
              recordingAudio.setStream("mic", stream),
          }),
        }),
        realtimeRoom: null,
      };
    }

    // Kept beside the adapter so the page can observe blocked browser playback
    // on the same room instance the adapter drives.
    const room = createLiveKitRoom({
      surface: "interview",
      token,
      // The stored microphone and speaker choices from the waiting room are
      // applied to the room constructor: the capture default selects the
      // published microphone, the output selects where remote audio plays.
      audioCaptureDefaults: storedDevices?.micId
        ? { deviceId: storedDevices.micId }
        : undefined,
      audioOutput: storedDevices?.speakerId
        ? { deviceId: storedDevices.speakerId }
        : undefined,
    });
    return {
      gate: startGate,
      adapter: rejectTypedAnswers(
        gateAdapterStart(
          createRealtimeAdapter({
            kind: "interviewer",
            candidateName: INTERVIEW_CANDIDATE_NAME,
            room,
            // The room is rebuilt on rejoin, so the transcript must come from
            // the turns the server already persisted rather than from memory.
            // A slow or failed load is not fatal: the adapter lets the live
            // conversation continue and the next request tries again.
            loadHistory: () => loadPersistedTurns(token),
          }),
          startGate,
        ),
      ),
      realtimeRoom: room,
    };
  }, [attempt, isPresetRealtime, recordingAudio, storedDevices, token]);

  // A blocked autoplay is recovered only by a user gesture, so it is rendered
  // as a notice with its own control. Composed playback uses an audio element
  // the browser is already allowed to play, so it never takes this path.
  const audioPlayback = useAudioPlaybackControl(realtimeRoom);

  // Declared before useConversationRoom so the gate is open before the hook's
  // mount effect calls start. autoJoin (or a Join click) is the decision.
  useEffect(() => {
    if (joinRequested) gate.release();
  }, [gate, joinRequested]);

  // The waiting room adds ?autojoin=1 for a single click. Once consumed, drop
  // it so a reload or a back navigation does not silently reconnect the room.
  useEffect(() => {
    if (!isPresetRealtime || !autoJoin) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has("autojoin")) return;
    url.searchParams.delete("autojoin");
    window.history.replaceState(
      null,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }, [autoJoin, isPresetRealtime]);

  // The completion action is the approved end-interview request. It is
  // idempotent server-side, and the script single-flights it, so a server
  // end-call and an explicit End button cannot complete the interview twice.
  const completeInterview = useCallback(async () => {
    const outcome = await requestEndInterview(token);
    if (!outcome.ok) throw new Error(outcome.message);
  }, [token]);

  const script = useMemo(
    () =>
      interviewerScript({
        jobRole: interview.jobRole,
        evaluationMode: interview.evaluationMode,
        candidateName: INTERVIEW_CANDIDATE_NAME,
        complete: completeInterview,
      }),
    [
      completeInterview,
      interview.evaluationMode,
      interview.jobRole,
    ],
  );

  const view = useConversationRoom({
    adapter,
    script,
    candidateName: INTERVIEW_CANDIDATE_NAME,
    // The waiting room's microphone choice applies as soon as the room is
    // ready; an explicit tap in the room always wins.
    initialMicOn,
    micDeviceId: storedDevices?.micId ?? null,
  });

  // The waiting room is the only place that can turn the camera on, and its
  // checkbox is the consent. Nothing here asks for either again: the room just
  // records the same camera once the conversation is live, for the candidate's
  // own review. Failures are silent, so a denied camera or a failed upload can
  // never disturb the interview.
  const shouldRecord =
    storedDevices?.cameraOn === true &&
    storedDevices.recordingConsent === true &&
    storedDevices.recordingConsentAt !== null &&
    storedDevices.recordingConsentVersion === RECORDING_CONSENT_VERSION;
  const recordingLive =
    view.status === "ready" ||
    view.status === "listening" ||
    view.status === "thinking" ||
    view.status === "speaking";
  const recordingFinished = view.status === "finishing" || view.status === "done";
  const recorderRef = useRef<ReturnType<typeof createInterviewRecording> | null>(
    null,
  );
  const recorderStartedRef = useRef(false);
  const recorderStoppedRef = useRef(false);
  const [recordingActive, setRecordingActive] = useState(false);

  useEffect(() => {
    if (!shouldRecord || !recordingLive || recorderStartedRef.current) return;
    recorderStartedRef.current = true;
    const recorder = createInterviewRecording({
      sessionId: interview.sessionId,
      consentedAt: new Date(
        storedDevices?.recordingConsentAt ?? Date.now(),
      ).toISOString(),
      consentVersion: storedDevices?.recordingConsentVersion ?? undefined,
      onActiveChange: setRecordingActive,
    });
    recorderRef.current = recorder;
    recordingAudio.setRecorder(recorder);
    void recorder.start(storedDevices?.cameraId ?? undefined);
  }, [interview.sessionId, recordingLive, recordingAudio, shouldRecord, storedDevices]);

  // The realtime room gains audio tracks after connecting (interviewer
  // playback) and whenever the candidate mutes. Re-read the room's live tracks
  // and re-mix only when the set of tracks actually changed.
  useEffect(() => {
    if (!shouldRecord || !recordingActive || !realtimeRoom) return;
    const sync = () => {
      recordingAudio.setStream("realtime", realtimeRoom.recordingAudioStream());
    };
    sync();
    const timer = setInterval(sync, 1_500);
    return () => clearInterval(timer);
  }, [recordingActive, realtimeRoom, recordingAudio, shouldRecord]);

  useEffect(() => {
    if (!shouldRecord || !recordingFinished) return;
    const recorder = recorderRef.current;
    if (!recorder || recorderStoppedRef.current) return;
    recorderStoppedRef.current = true;
    void recorder.stopAndUpload();
    recordingAudio.clear();
  }, [recordingAudio, recordingFinished, shouldRecord]);

  // A navigation away from the room ends the recording too. `stopAndUpload`
  // is single-flight, so this cannot upload a second copy after the finish
  // effect already stopped the recorder.
  useEffect(() => {
    return () => {
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (!recorder) return;
      recorderStoppedRef.current = true;
      void recorder.stopAndUpload();
      recordingAudio.clear();
      recorder.dispose();
    };
  }, [recordingAudio]);

  // Rejoin is a new connection attempt, never a retry of the disposed one.
  // Both runtimes can be rebuilt: a restored page or a setup that disposed its
  // transport is recoverable without a full reload. The gate is already open
  // from attempt > 0; keeping joinRequested true also prevents the Join
  // control from reappearing.
  const rejoin = useCallback(() => {
    setJoinRequested(true);
    setAttempt((current) => current + 1);
  }, []);

  // Restoring the room can reuse an adapter whose teardown already ran: Next's
  // client navigation tears the room's effects down while keeping its state, so
  // coming back hits a disposed transport. Rebuild once automatically instead of
  // showing a dead room; if the replacement also fails, the Rejoin control stays
  // for the candidate. Two is a bound, not a loop.
  const autoRejoinsRef = useRef(0);
  useEffect(() => {
    if (!view.rejoinRequired || view.status === "done") return;
    if (autoRejoinsRef.current >= 2) return;
    autoRejoinsRef.current += 1;
    setJoinRequested(true);
    setAttempt((current) => current + 1);
  }, [view.rejoinRequired, view.status]);

  // A page restored from the back/forward cache keeps this component's React
  // state, including an adapter the cleanup already disposed. Rebuilding the
  // adapter is the only recovery; without this the room answers every action
  // with "The conversation is no longer available.". The helper keeps two
  // restores safe: it never opens a realtime room the candidate did not join,
  // and never replaces the adapter of a finished room.
  const restoreStateRef = useRef({
    status: view.status,
    joinRequested,
  });
  useEffect(() => {
    restoreStateRef.current = { status: view.status, joinRequested };
  }, [joinRequested, view.status]);
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      const state = restoreStateRef.current;
      if (
        !shouldRebuildOnRestore({
          persisted: event.persisted,
          status: state.status,
          isPresetRealtime,
          joinRequested: state.joinRequested,
        })
      ) {
        return;
      }
      setJoinRequested(true);
      setAttempt((current) => current + 1);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [isPresetRealtime]);

  return (
    <InterviewRoomView
      view={view}
      token={token}
      interview={interview}
      isPresetRealtime={isPresetRealtime}
      autoJoin={autoJoin}
      joinRequested={joinRequested}
      onJoin={() => setJoinRequested(true)}
      onRejoin={rejoin}
      audioPlaybackBlocked={audioPlayback.blocked}
      onStartAudio={audioPlayback.startAudio}
      recordingActive={recordingActive}
    />
  );
}

/**
 * The single interview room view. Both runtimes render through it; only the
 * adapter chosen above differs.
 */
function InterviewRoomView({
  view,
  token,
  interview,
  isPresetRealtime,
  autoJoin,
  joinRequested,
  onJoin,
  onRejoin,
  audioPlaybackBlocked,
  onStartAudio,
  recordingActive,
}: {
  view: ConversationRoomView;
  token: string;
  interview: InvitationView;
  isPresetRealtime: boolean;
  autoJoin: boolean;
  joinRequested: boolean;
  onJoin: () => void;
  onRejoin: () => void;
  audioPlaybackBlocked: boolean;
  onStartAudio: () => Promise<void>;
  recordingActive: boolean;
}) {
  const showJoin =
    isPresetRealtime &&
    !autoJoin &&
    !joinRequested &&
    view.status !== "done";

  // A disconnected room, a disposed composed adapter or a session that now
  // answers 404 is recovered with a new adapter, not the hook's last-action
  // retry. Every other failure keeps the ordinary retry path.
  const rejoinAvailable = view.status !== "done" && view.rejoinRequired;

  // The realtime worker has no typed-answer handler, so this page shows an
  // annotated but inert typed bar. The composed interview and both planners
  // keep the shared typed input.
  const shellView = isPresetRealtime ? lockTypedAnswers(view) : view;

  return (
    <ConversationShell
      view={shellView}
      copy={{
        title: `Mock Interview for ${interview.jobRole}`,
        subtitle: `${interview.categoryNameSnapshot} - ${evaluationModeLabel(interview.evaluationMode)} mode`,
        typedAriaLabel: isPresetRealtime
          ? TYPED_UNAVAILABLE_MESSAGE
          : "Your interview answer",
        typedPlaceholder: isPresetRealtime
          ? TYPED_UNAVAILABLE_MESSAGE
          : undefined,
        typedSubmitVariant: "primary",
        endedMessage:
          "The interview has ended. Your transcript has been saved.",
        overlayTitle: "Live transcription",
        overlayEmpty: "The conversation will appear here as it happens.",
      }}
      extras={{
        headerActions: (
          <div className="flex flex-wrap items-center gap-2">
            {showJoin ? (
              <button
                type="button"
                onClick={onJoin}
                className="inline-flex h-10 items-center rounded-full border border-line px-5 text-sm font-semibold text-ink-soft"
              >
                Join WebRTC call
              </button>
            ) : null}
            {view.status === "done" ? null : (
              <EndInterviewButton
                token={token}
                feedbackHref={`/dashboard/interview/${interview.sessionId}/feedback`}
                onEnded={() => view.finish()}
              />
            )}
          </div>
        ),
        // A blocked autoplay is not an error: the room is connected and the
        // transcript continues, but the interviewer is inaudible until the
        // browser receives a user gesture. The shared notice disappears when
        // LiveKit reports playback resumed.
        notices: isPresetRealtime || recordingActive ? (
          <>
            {isPresetRealtime ? (
              <AudioPlaybackNotice
                blocked={audioPlaybackBlocked}
                onStartAudio={onStartAudio}
              />
            ) : null}
            {recordingActive ? (
              <p className="text-xs text-ink-muted" role="status">
                Camera recording for your review. Deleted after{" "}
                {RECORDING_RETENTION_HOURS} hours.
              </p>
            ) : null}
          </>
        ) : undefined,
        // A disconnected realtime room needs a new adapter, not the hook's
        // last-action retry. Other retryable failures keep the generic retry.
        extraAfterError: rejoinAvailable ? (
          <button
            type="button"
            onClick={onRejoin}
            className="btn-ghost self-center"
          >
            {isPresetRealtime ? "Rejoin call" : "Rejoin interview"}
          </button>
        ) : view.retry ? (
          <button
            type="button"
            onClick={() => view.retry?.()}
            className="btn-ghost self-center"
          >
            Try again
          </button>
        ) : undefined,
      }}
    />
  );
}

