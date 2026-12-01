"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MessageSquare, Mic, MicOff, X } from "lucide-react";
import { Room, RoomEvent, Track, type RemoteParticipant } from "livekit-client";
import { EndInterviewButton } from "@/components/interview/EndInterviewButton";
import { useOverlayFocusTrap } from "@/components/interview/use-overlay-focus-trap";
import { VoiceRoomPanels } from "@/components/interview/VoiceRoomPanels";
import { readDevicePreferences, saveDevicePreferences } from "@/lib/interview/device-preferences";
import { setBrowserMicEnabled } from "@/lib/interview/livekit-mic";
import { applyLatestMuteIntent } from "@/lib/interview/mute-intent";
import { CAPTION_TOPIC } from "@/lib/interview/generation-contract.mjs";
import type { TranscriptEntry } from "@/lib/interview/room";

/**
 * LiveKit WebRTC interview room. The invitation token is exchanged server-side
 * for a room-scoped participant credential; only the microphone is published —
 * the camera is never an AI input.
 *
 * The call transport is LiveKit; this component is the candidate's one room UI:
 * two participant panels, AI states and an independently openable live
 * conversation overlay backed by the token-scoped transcript.
 */
type RoomStatus = "idle" | "connecting" | "connected" | "reconnecting";
type CaptionSpeaker = "agent" | "candidate";

/** One caption frame, keyed by its stable provider item id. */
type CaptionFrame = {
  speaker: CaptionSpeaker;
  itemId: string;
  text: string;
  isFinal: boolean;
  /** Producer-supplied content order for this item (not arrival order). */
  revision?: number;
  /** Monotonic arrival order, used to pick the newest line per speaker. */
  sequence: number;
};

/** Bound the whole transcript request, including the body read. */
const TRANSCRIPT_POLL_TIMEOUT_MS = 10_000;

// PR #13's local track helper and GHOST class are superseded: PR #14 moved the
// helper to `@/lib/interview/livekit-mic` (setBrowserMicEnabled, imported above)
// and the class to the shared `btn-ghost`. The transcript deadline above stays.


export function WebRTCRoom({
  token,
  sessionId,
  jobRole,
  autoJoin = false,
}: {
  token: string;
  sessionId: string;
  jobRole: string;
  autoJoin?: boolean;
}) {
  const roomRef = useRef<Room | null>(null);
  const audioRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const leavingRef = useRef(false);
  const didAutoJoinRef = useRef(false);
  // Latest mute intent, including toggles made while a token request or a
  // connection is still in flight. The saved preference is only the initial
  // value; the ref is what the joining flow must re-read before publishing.
  const muteIntentRef = useRef(false);
  // Sequence of mute toggles, so an older in-flight operation cannot apply
  // its result over a newer intent.
  const muteToggleRef = useRef(0);
  // Only the newest transcript request may replace the displayed messages.
  const transcriptRequestRef = useRef(0);
  // At most one transcript request in flight: a new poll must not invalidate
  // a request that is still loading.
  const transcriptInFlightRef = useRef(false);
  const [status, setStatus] = useState<RoomStatus>("idle");
  const [joined, setJoined] = useState(false);
  const [participants, setParticipants] = useState<string[]>([]);
  const [muted, setMuted] = useState(false);
  const [ended, setEnded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [messages, setMessages] = useState<TranscriptEntry[]>([]);
  const [overlayOpen, setOverlayOpen] = useState(false);
  // Per-item draft state: a newer frame for the same id replaces the old text
  // (auto-correction), so partials stream without stacking duplicate lines.
  const [captions, setCaptions] = useState<Record<string, CaptionFrame>>({});
  const captionSequenceRef = useRef(0);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [isUserSpeaking, setIsUserSpeaking] = useState(false);

  useEffect(() => () => {
    leavingRef.current = true;
    void roomRef.current?.disconnect();
    roomRef.current = null;
  }, []);

  const loadTranscript = useCallback(async () => {
    // Serialize polls: starting a newer request must not discard an older one
    // that is still in flight (and may be the only successful response).
    if (transcriptInFlightRef.current) return;
    transcriptInFlightRef.current = true;
    const request = ++transcriptRequestRef.current;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TRANSCRIPT_POLL_TIMEOUT_MS);
    try {
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/turns`,
        { cache: "no-store", signal: controller.signal },
      );
      if (!response.ok) return;
      const body = (await response.json()) as { messages: TranscriptEntry[] };
      // Keep the stale-response guard after parsing so older data can never
      // replace messages already applied by a newer request. An aborted read
      // throws above and releases the slot in finally for the next poll.
      if (request !== transcriptRequestRef.current) return;
      setMessages(body.messages ?? []);
    } catch {
      // Network error or deadline expiry: the next poll retries.
    } finally {
      clearTimeout(timeout);
      transcriptInFlightRef.current = false;
    }
  }, [token]);

  useEffect(() => {
    const timer = setInterval(() => void loadTranscript(), 4000);
    // Prime once off the effect body so React does not flag a cascading render.
    const prime = setTimeout(() => void loadTranscript(), 0);
    return () => {
      clearInterval(timer);
      clearTimeout(prime);
    };
  }, [loadTranscript]);

  /** Overlay dialog: focus in, Escape to close, focus back to the opener. */
  // PR #14's shared hook owns the dialog behaviour; PR #13's refinement (focus
  // a real control rather than the panel so Shift+Tab stays trapped) is folded
  // into that hook for both interview rooms.
  useOverlayFocusTrap(overlayOpen, overlayRef, () => setOverlayOpen(false));

  const refreshParticipants = useCallback((room: Room) => {
    setParticipants([...room.remoteParticipants.values()].map((p: RemoteParticipant) => p.identity));
  }, []);

  function clearAudio() {
    audioRef.current?.replaceChildren();
  }

  /**
   * Apply a caption frame: same id replaces old text; stale drafts lose.
   * `sequence` is arrival order only — the producer's per-item `revision` is
   * the sole ordering signal for competing drafts of the same item.
   */
  const applyCaptionFrame = useCallback(
    (frame: {
      speaker: CaptionSpeaker;
      itemId: string;
      text: string;
      isFinal: boolean;
      revision?: number;
    }) => {
      const sequence = ++captionSequenceRef.current;
      setCaptions((current) => {
        const previous = current[frame.itemId];
        // A late draft must never overwrite a final for the same item.
        if (previous?.isFinal && !frame.isFinal) return current;
        if (previous) {
          // Reject older content: arrival sequence is not content order.
          if (
            frame.revision !== undefined &&
            previous.revision !== undefined &&
            frame.revision < previous.revision
          ) {
            return current;
          }
          // A shorter non-final frame is only a valid auto-correction when the
          // producer's revision proves it is newer than the held draft.
          if (
            !frame.isFinal &&
            frame.text.length < previous.text.length &&
            !(
              frame.revision !== undefined &&
              previous.revision !== undefined &&
              frame.revision > previous.revision
            )
          ) {
            return current;
          }
        }
        return { ...current, [frame.itemId]: { ...frame, sequence } };
      });
    },
    [],
  );

  const join = useCallback(async () => {
    setError(null);
    setNotice(null);
    setStatus("connecting");
    leavingRef.current = false;
    const preferences = readDevicePreferences();
    // Never carry a stale mute state across a rejoin. The stored preference is
    // the initial intent; the ref stays authoritative while the token request
    // and connection are pending.
    muteIntentRef.current = preferences.muted;
    setMuted(preferences.muted);
    const supportsOutputSelection =
      typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
    try {
      const response = await fetch(
        `/api/v1/interviews/invitations/${encodeURIComponent(token)}/webrtc/token`,
        { method: "POST" },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        setError(body?.error?.message ?? "The live room could not be created.");
        setStatus("idle");
        return;
      }
      const body = (await response.json()) as { url: string; token: string };
      // The user may have left while the token request was in flight. Do not
      // create a room (or open the microphone) for an unmounted component.
      if (leavingRef.current) return;
      // The token route has already activated the session; expose End even if
      // the LiveKit connection itself cannot be established.
      setJoined(true);

      const room = new Room({
        adaptiveStream: true,
        dynacast: true,
        audioCaptureDefaults: preferences.micId ? { deviceId: preferences.micId } : undefined,
        audioOutput:
          preferences.speakerId && supportsOutputSelection
            ? { deviceId: preferences.speakerId }
            : undefined,
      });
      roomRef.current = room;
      room.on(RoomEvent.ParticipantConnected, () => refreshParticipants(room));
      room.on(RoomEvent.ParticipantDisconnected, () => refreshParticipants(room));
      room.on(RoomEvent.TrackSubscribed, (track) => {
        if (track.kind === Track.Kind.Audio) {
          const element = track.attach();
          audioRef.current?.appendChild(element);
        }
      });
      room.on(RoomEvent.TrackUnsubscribed, (track) => {
        track.detach().forEach((element) => element.remove());
      });
      room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
        if (topic !== CAPTION_TOPIC) return;
        try {
          const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
            speaker?: unknown;
            itemId?: unknown;
            text?: unknown;
            isFinal?: unknown;
            revision?: unknown;
          };
          // A missing/invalid revision is treated as "no ordering signal":
          // safer than trusting arrival order for same-item corrections.
          const revision =
            typeof parsed.revision === "number" &&
            Number.isSafeInteger(parsed.revision) &&
            parsed.revision >= 0
              ? parsed.revision
              : undefined;
          // Ignore malformed or incomplete packets; never let them clear or
          // corrupt a live caption line.
          if (
            (parsed.speaker === "agent" || parsed.speaker === "candidate") &&
            typeof parsed.itemId === "string" &&
            parsed.itemId.length > 0 &&
            typeof parsed.text === "string" &&
            typeof parsed.isFinal === "boolean"
          ) {
            applyCaptionFrame({
              speaker: parsed.speaker,
              itemId: parsed.itemId,
              text: parsed.text,
              isFinal: parsed.isFinal,
              revision,
            });
          }
        } catch {
          // Ignore malformed caption packets.
        }
      });
      room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const local = room.localParticipant.identity;
        setIsAgentSpeaking(speakers.some((speaker) => speaker.identity !== local));
        setIsUserSpeaking(speakers.some((speaker) => speaker.identity === local));
      });
      room.on(RoomEvent.Reconnecting, () => setStatus("reconnecting"));
      room.on(RoomEvent.Reconnected, () => {
        setStatus("connected");
        setNotice(null);
        refreshParticipants(room);
      });
      room.on(RoomEvent.Disconnected, () => {
        clearAudio();
        setParticipants([]);
        setStatus("idle");
        if (!leavingRef.current) {
          setNotice("The live room disconnected. Rejoin to continue the interview.");
        }
      });

      await room.connect(body.url, body.token);
      // A leave during connect cannot be handled by the unmount cleanup (it
      // only sees a still-null roomRef). Release this room before enabling the
      // microphone so audio cannot stay live after the candidate left.
      if (leavingRef.current) {
        await room.disconnect();
        return;
      }
      // The helper re-reads the mute intent after each await, so a Mute click
      // during token fetching or publication cannot leave audio publishing.
      const published = await applyLatestMuteIntent(
        room.localParticipant,
        () => muteIntentRef.current,
      );
      const micUnavailable = !published;
      setBrowserMicEnabled(room, !muteIntentRef.current && !micUnavailable);
      // Reflect the actual track state, not the requested state — a permission
      // denial or a rejoin must never show "muted" while audio is being sent.
      const actualMuted = micUnavailable || !room.localParticipant.isMicrophoneEnabled;
      muteIntentRef.current = actualMuted;
      setMuted(actualMuted);
      if (micUnavailable) {
        setNotice("Microphone unavailable — you can listen to the interviewer.");
      }
      refreshParticipants(room);
      setStatus("connected");
      void loadTranscript();
    } catch {
      setError("The live room could not be reached. Check the server configuration.");
      setStatus("idle");
    }
  }, [token, loadTranscript, refreshParticipants, applyCaptionFrame]);

  // "Join now" in the waiting room is the single join action: connect
  // immediately on arrival, without asking the candidate to click again.
  useEffect(() => {
    if (!autoJoin || didAutoJoinRef.current) return;
    didAutoJoinRef.current = true;
    // Drop the one-shot flag from the URL before connecting.
    window.history.replaceState(null, "", `/interview/${token}/room`);
    // A microtask cannot be cancelled by the route-transition cleanup that
    // previously swallowed the deferred join.
    queueMicrotask(() => void join());
  }, [autoJoin, token, join]);

  async function leave() {
    leavingRef.current = true;
    await roomRef.current?.disconnect();
    roomRef.current = null;
    clearAudio();
    setParticipants([]);
    setStatus("idle");
  }

  async function toggleMute() {
    const participant = roomRef.current?.localParticipant;
    const toggle = ++muteToggleRef.current;
    const next = !muteIntentRef.current;
    muteIntentRef.current = next;
    if (!participant) {
      setMuted(next);
      saveMutePreference(next);
      return;
    }
    // Converge on the newest intent instead of applying a captured value:
    // each await can be overtaken by another toggle.
    const published = await applyLatestMuteIntent(participant, () => muteIntentRef.current);
    if (!published) {
      if (toggle !== muteToggleRef.current) return;
      muteIntentRef.current = true;
      setMuted(true);
      saveMutePreference(true);
      setNotice("Microphone unavailable — you can listen to the interviewer.");
      return;
    }
    if (toggle !== muteToggleRef.current) return; // a newer toggle owns the UI write
    const actual = !participant.isMicrophoneEnabled;
    muteIntentRef.current = actual;
    setBrowserMicEnabled(roomRef.current, !actual);
    setMuted(actual);
    saveMutePreference(actual);
  }

  function saveMutePreference(nextMuted: boolean) {
    const current = readDevicePreferences();
    saveDevicePreferences({ ...current, muted: nextMuted });
  }

  /** Newest frame for a speaker across all turns (finals and drafts alike). */
  function latestCaption(speaker: CaptionSpeaker): string {
    let newest: CaptionFrame | null = null;
    for (const frame of Object.values(captions)) {
      if (frame.speaker !== speaker) continue;
      if (!newest || frame.sequence > newest.sequence) newest = frame;
    }
    return newest?.text ?? "";
  }

  const agentCaption = latestCaption("agent");
  const candidateCaption = latestCaption("candidate");

  const aiState =
    status === "connected" || status === "reconnecting"
      ? participants.length > 0
        ? "Interviewer connected — listening"
        : "Waiting for the interviewer"
      : "Not connected";

  if (ended) {
    return (
      <section aria-label="Interview room" className="flex flex-col gap-3 rounded-2xl border border-emerald-400/40 bg-surface p-5 text-sm text-ink">
        The interview has ended. Your transcript has been saved.
      </section>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">Mock Interview for {jobRole}</h1>
          <p className="mt-1 text-xs text-ink-muted">
            {status === "connected"
              ? `Connected · ${participants.length} other participant(s)`
              : status === "connecting"
                ? "Connecting…"
                : status === "reconnecting"
                  ? "Reconnecting…"
                  : "Voice session not joined"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setOverlayOpen((open) => !open)} className="btn-ghost">
            {overlayOpen ? <X className="h-4 w-4" aria-hidden /> : <MessageSquare className="h-4 w-4" aria-hidden />}
            {overlayOpen ? "Hide live transcription" : "View live transcription"}
          </button>
          {joined ? (
            <div className="flex flex-wrap items-center gap-2">
              {status === "idle" ? (
                <button
                  type="button"
                  onClick={() => void join()}
                  className="inline-flex h-10 items-center gap-2 rounded-full border border-line px-5 text-sm font-semibold text-ink-soft"
                >
                  Rejoin call
                </button>
              ) : null}
              <EndInterviewButton
                token={token}
                feedbackHref={`/dashboard/interview/${sessionId}/feedback`}
                onEnded={() => {
                  setEnded(true);
                  void leave();
                }}
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void join()}
              disabled={status === "connecting"}
              className="inline-flex h-10 items-center gap-2 rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 disabled:opacity-60"
            >
              {status === "connecting" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Join WebRTC call
            </button>
          )}
        </div>
      </section>

      <VoiceRoomPanels
        isAgentSpeaking={isAgentSpeaking}
        isUserSpeaking={isUserSpeaking}
        muted={muted}
        agentCaption={agentCaption}
        candidateCaption={candidateCaption}
        onToggleMute={() => void toggleMute()}
        showMicControl={false}
        agentState={aiState}
      />

      <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-2">
        <button
          type="button"
          onClick={() => void toggleMute()}
          aria-label={muted ? "Turn on microphone" : "Turn off microphone"}
          aria-pressed={!muted}
          className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400 ${
            muted
              ? "border-line bg-raised text-ink-soft hover:border-ink-muted"
              : "border-emerald-400/60 bg-emerald-400/15 text-emerald-300"
          }`}>
          {muted ? <Mic className="h-4 w-4" aria-hidden /> : <MicOff className="h-4 w-4" aria-hidden />}
        </button>
      </div>

      <div ref={audioRef} aria-hidden />
      {notice ? <p className="text-xs text-amber-300" role="status">{notice}</p> : null}
      {error ? <p className="text-sm text-red-400" role="alert">{error}</p> : null}

      {overlayOpen ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60" role="dialog" aria-modal="true" aria-labelledby="conversation-heading" aria-label="Live transcription">
          <button type="button" aria-label="Close live transcription" onClick={() => setOverlayOpen(false)} className="absolute inset-0 cursor-default" />
          <div ref={overlayRef} tabIndex={-1} className="relative z-10 flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto border-l border-line bg-surface p-5 outline-none">
            <div className="flex items-center justify-between">
              <h2 id="conversation-heading" className="font-display text-lg font-semibold text-ink">Live transcription</h2>
              <button type="button" onClick={() => setOverlayOpen(false)} className="btn-ghost">Close</button>
            </div>
            {messages.length === 0 ? (
              <p className="text-sm text-ink-muted">The conversation will appear here as it happens.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {messages.map((message) => (
                  <div key={message.sequenceNumber} className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${message.speakerType === "candidate" ? "self-end bg-emerald-400/15 text-ink" : "self-start bg-raised text-ink-soft"}`}>
                    <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                      {message.speakerType === "candidate" ? "You" : "AI"}
                    </span>
                    {message.contentText}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
