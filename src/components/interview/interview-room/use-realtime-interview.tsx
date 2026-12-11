"use client";

/**
 * @deprecated Superseded by the shared conversation core: `useConversationRoom`
 * with the realtime adapter, rendered through `ConversationShell`. Kept
 * temporarily as a reference implementation for the behaviour it encoded
 * (one-click join, caption ordering, worker-driven completion). Nothing in the
 * app imports it any more; its own tests still exercise it. Rejoin after a
 * disconnect now belongs to a fresh adapter instance in the page, not here. Do
 * not add features to this file.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Room, RoomEvent, Track, type RemoteParticipant } from "livekit-client";
import { EndInterviewButton } from "@/components/interview/EndInterviewButton";
import type { VoiceRoomShellProps } from "@/components/interview/VoiceRoomShell";
import {
  readStoredDevicePreferences,
  realtimeInterviewPreferences,
  saveDevicePreferences,
} from "@/lib/interview/device-preferences";
import { setBrowserMicEnabled } from "@/lib/interview/livekit-mic";
import { applyLatestMuteIntent } from "@/lib/interview/mute-intent";
import { CAPTION_TOPIC } from "@/lib/interview/generation-contract.mjs";
import {
  captionTranscriptLines,
  orderedCaptionLines,
  reconcileCaptionHistory,
} from "@/lib/interview/caption-conversation";
import type { TranscriptEntry } from "@/lib/interview/room";
import {
  applyCaptionFrame,
  createTranscriptPollGuard,
  latestCaption,
  parseCaptionFramePacket,
  type CaptionFrame,
  type CaptionSpeaker,
} from "@/lib/interview/interview-room/realtime-captions";

/**
 * LiveKit realtime interview adapter. The invitation token is exchanged
 * server-side for a room-scoped participant credential; only the microphone is
 * published — the camera is never an AI input.
 */
type RoomStatus = "idle" | "connecting" | "connected" | "reconnecting";

/** Bound the whole transcript request, including the body read. */
const TRANSCRIPT_POLL_TIMEOUT_MS = 10_000;

export function useRealtimeInterview({
  token,
  sessionId,
  jobRole,
  autoJoin = false,
}: {
  token: string;
  sessionId: string;
  jobRole: string;
  autoJoin?: boolean;
}): VoiceRoomShellProps {
  const roomRef = useRef<Room | null>(null);
  const audioRef = useRef<HTMLDivElement | null>(null);
  const leavingRef = useRef(false);
  // Set in effect setup and cleared in cleanup so a queued auto-join cannot
  // fetch a token or create a room after the component unmounted.
  const mountedRef = useRef(false);
  const didAutoJoinRef = useRef(false);
  // Latest mute intent, including toggles made while a token request or a
  // connection is still in flight. The saved preference is only the initial
  // value; the ref is what the joining flow must re-read before publishing.
  // No stored decision means muted: a direct room link is not consent.
  const muteIntentRef = useRef(true);
  // Sequence of mute toggles, so an older in-flight operation cannot apply
  // its result over a newer intent.
  const muteToggleRef = useRef(0);
  // Only the newest transcript request may replace the displayed messages and
  // at most one request may be in flight.
  const transcriptPollRef = useRef(createTranscriptPollGuard());
  const [status, setStatus] = useState<RoomStatus>("idle");
  const [joined, setJoined] = useState(false);
  const [participants, setParticipants] = useState<string[]>([]);
  const [muted, setMuted] = useState(true);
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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      leavingRef.current = true;
      void roomRef.current?.disconnect();
      roomRef.current = null;
    };
  }, []);

  const loadTranscript = useCallback(async () => {
    const request = transcriptPollRef.current.begin();
    // Serialize polls: starting a newer request must not discard an older one
    // that is still in flight (and may be the only successful response).
    if (request === null) return;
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
      if (!transcriptPollRef.current.isLatest(request)) return;
      setMessages(body.messages ?? []);
    } catch {
      // Network error or deadline expiry: the next poll retries.
    } finally {
      clearTimeout(timeout);
      transcriptPollRef.current.end();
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
  const applyFrame = useCallback(
    (frame: Parameters<typeof applyCaptionFrame>[1]) => {
      const sequence = ++captionSequenceRef.current;
      setCaptions((current) => applyCaptionFrame(current, frame, sequence));
    },
    [],
  );

  const join = useCallback(async () => {
    // A queued auto-join must not start work for an unmounted room.
    if (!mountedRef.current) return;
    setError(null);
    setNotice(null);
    setStatus("connecting");
    leavingRef.current = false;
    // Only an explicit stored choice is consent to publish. No stored choice
    // (direct room link, cleared session) joins muted; the readDevicePreferences
    // default of muted:false is a form value, not a decision.
    const preferences = realtimeInterviewPreferences(readStoredDevicePreferences());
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
      // The user may have left (or the component unmounted) while the token
      // request was in flight. Do not create a room or open the microphone.
      if (!mountedRef.current || leavingRef.current) return;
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
          const frame = parseCaptionFramePacket(
            JSON.parse(new TextDecoder().decode(payload)),
          );
          if (frame) applyFrame(frame);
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
      if (!mountedRef.current || leavingRef.current) {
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
  }, [token, loadTranscript, refreshParticipants, applyFrame]);

  // "Join now" in the waiting room is the single join action: connect
  // immediately on arrival, without asking the candidate to click again.
  useEffect(() => {
    if (!autoJoin || didAutoJoinRef.current) return;
    didAutoJoinRef.current = true;
    // Drop the one-shot flag from the URL before connecting.
    window.history.replaceState(null, "", `/interview/${token}/room`);
    // A microtask cannot be cancelled by the route-transition cleanup that
    // previously swallowed the deferred join, so re-check mount state when it
    // actually runs.
    queueMicrotask(() => {
      if (!mountedRef.current) return;
      void join();
    });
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
    const current = realtimeInterviewPreferences(readStoredDevicePreferences());
    saveDevicePreferences({ ...current, muted: nextMuted });
  }

  /** Newest frame for a speaker across all turns (finals and drafts alike). */
  function latestCaptionFor(speaker: CaptionSpeaker): string {
    return latestCaption(captions, speaker);
  }

  const agentCaption = latestCaptionFor("agent");
  const candidateCaption = latestCaptionFor("candidate");

  // Full conversation from the item-keyed caption store: one line per item id
  // (a streaming draft updates in place), newest last. The panels show the two
  // newest lines; the overlay keeps the persisted history and appends only the
  // live turns a poll has not stored yet.
  const captionConversation = orderedCaptionLines(captions);
  const transcriptLines = captionTranscriptLines(captionConversation, "AI", 2);
  const overlayConversation = reconcileCaptionHistory(
    messages.map((message) => ({
      speaker: message.speakerType === "candidate" ? ("candidate" as const) : ("agent" as const),
      text: message.contentText,
      // Persisted turns carry the caption frame identity when the agent sent one.
      itemId: message.captionItemId ?? undefined,
    })),
    captionConversation,
  );
  const overlayLines = captionTranscriptLines(overlayConversation, "AI");

  const aiState =
    status === "connected" || status === "reconnecting"
      ? participants.length > 0
        ? "Interviewer connected — listening"
        : "Waiting for the interviewer"
      : "Not connected";

  return {
    title: `Mock Interview for ${jobRole}`,
    subtitle:
      status === "connected"
        ? `Connected · ${participants.length} other participant(s)`
        : status === "connecting"
          ? "Connecting…"
          : status === "reconnecting"
            ? "Reconnecting…"
            : "Voice session not joined",
    headerActions: joined ? (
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
    ),
    isAgentSpeaking,
    isUserSpeaking,
    muted,
    agentCaption,
    candidateCaption,
    // Only override the per-speaker captions once a real turn exists, so the
    // pre-caption placeholder lines are unchanged.
    transcriptLines: transcriptLines.length > 0 ? transcriptLines : undefined,
    onToggleMute: () => void toggleMute(),
    agentState: aiState,
    micActive: !muted,
    audioHostRef: audioRef,
    notices: notice ? <p className="text-xs text-amber-300" role="status">{notice}</p> : undefined,
    error,
    ended: ended
      ? {
          message: "The interview has ended. Your transcript has been saved.",
          variant: "replace",
        }
      : undefined,
    overlay: {
      open: overlayOpen,
      onToggle: () => setOverlayOpen((open) => !open),
      headingId: "conversation-heading",
      ariaLabel: "Live transcription",
      emptyMessage: "The conversation will appear here as it happens.",
      children:
        overlayLines.length > 0 ? (
          <div className="flex flex-col gap-2">
            {overlayLines.map((line, index) => (
              <div
                key={`${line.speaker}-${index}`}
                className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${line.speaker === "You" ? "self-end bg-emerald-400/15 text-ink" : "self-start bg-raised text-ink-soft"}`}
              >
                <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                  {line.speaker}
                </span>
                {line.text}
              </div>
            ))}
          </div>
        ) : undefined,
    },
  };
}
