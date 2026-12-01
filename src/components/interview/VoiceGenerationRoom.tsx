"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Mic, MicOff, PhoneOff, RotateCcw, Send } from "lucide-react";
import { Room, RoomEvent, Track } from "livekit-client";
import { GenerationConfirmation, type ConfirmableConfig } from "@/components/interview/GenerationConfirmation";
import { VoiceRoomPanels } from "@/components/interview/VoiceRoomPanels";
import { setBrowserMicEnabled } from "@/lib/interview/livekit-mic";
import { CAPTION_TOPIC } from "@/lib/interview/generation-contract.mjs";
import { LK_TRANSCRIPTION_TOPIC, TYPED_TURN_TOPIC } from "@/lib/utils/constants";
import { applyLatestMuteIntent } from "@/lib/interview/mute-intent";

/**
 * Voice-driven interview generation. The same two-panel shape
 * as the live room, but the conversation plans the interview instead of
 * running it. Powered by the free Gemini Live + LiveKit stack already in use.
 */
type Status = "starting" | "connecting" | "connected" | "reconnecting" | "completed" | "error";

/** Advisory warning when a dispatched planner never joins the room. */
const NO_AGENT_WARNING = "The AI interviewer did not join in time. Leave and start a new interview generation.";

/**
 * A typed answer is held in the box until the worker joins: reliable LiveKit
 * data packets are not buffered for a participant that is not yet present.
 */
const TYPED_NOT_READY_NOTICE =
  "The AI interviewer is not ready yet. Your answer stays in the box — send it again once the interviewer joins.";

/** Browser-side bound for a typed answer; the worker re-validates every packet. */
const TYPED_TURN_MAX_CHARS = 2000;

// The startup gate moved to the effect's `active` flag plus server-side
// deduplication (PR #13), and setBrowserMicEnabled is now the shared helper in
// `@/lib/interview/livekit-mic` (PR #14, imported above): both old definitions
// are superseded.

interface GenerationConfig {
  jobRole: string;
  jobDescription: string;
  experienceLevel?: string;
  techStack?: string[];
  questionCount?: number;
  strictness: "supportive" | "balanced" | "rigorous";
  category: "general" | "technical" | "behavioral";
}

interface GenerationState {
  id: string;
  status: string;
  caption: { speaker: "agent" | "candidate"; text: string } | null;
  config: GenerationConfig | null;
  invitationPath: string | null;
}

type CaptionSpeaker = "agent" | "candidate";

/** One data-channel caption, keyed by the worker's stable `itemId`. */
interface TrackedCaption {
  speaker: CaptionSpeaker;
  text: string;
  isFinal: boolean;
  /** Producer content order for this item (not transport arrival order). */
  revision?: number;
  sequence: number;
}

export function VoiceGenerationRoom() {
  const router = useRouter();
  const roomRef = useRef<Room | null>(null);
  const audioRef = useRef<HTMLDivElement | null>(null);
  // Retained from PR #13 for the "planner never joined" timeout below.
  const startedAtRef = useRef(0);
  const agentPresentRef = useRef(false);
  const noAgentWarningRef = useRef(false);
  const [status, setStatus] = useState<Status>("starting");
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [generation, setGeneration] = useState<GenerationState | null>(null);
  const finishedRef = useRef(false);
  const [callFinished, setCallFinished] = useState(false);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [isUserSpeaking, setIsUserSpeaking] = useState(false);
  const [liveCaption, setLiveCaption] = useState<{ speaker: "agent" | "candidate"; text: string } | null>(null);
  // The planner's latest spoken line, kept separately from persisted
  // candidate captions so Repeat works before any answer has been stored.
  const [lastPlannerCaption, setLastPlannerCaption] = useState<string | null>(null);
  const [agentPresent, setAgentPresent] = useState(false);
  const [typedDraft, setTypedDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  /** Close the voice call once the agent's closing TTS has finished.
   *  Declared before the data-channel handler that calls it: the rule forbids
   *  reading a later function declaration from an effect closure. */
  const finishGeneration = useCallback(() => {
    void roomRef.current?.disconnect();
    setCallFinished(true);
  }, []);

  useEffect(() => {
    // Each effect setup owns its startup. Strict Mode's setup-cleanup-setup
    // replays it, and cleanup invalidates this flag so work started by a dead
    // setup can never attach a room to the live component. A cancelled setup
    // sends no request; preventing duplicates once a POST is in flight is a
    // separate idempotency/server-reuse decision, not guaranteed here.
    let active = true;
    roomRef.current = null;
    startedAtRef.current = Date.now();
    // A joined worker resolves these two notices; unrelated errors stay put.
    const clearJoinNotices = () =>
      setError((current) =>
        current === NO_AGENT_WARNING || current === TYPED_NOT_READY_NOTICE ? null : current,
      );

    async function start() {
      try {
        // Cleanup may have run before this deferred setup started: do not
        // create an orphaned generation for a component that is already gone.
        if (!active) return;
        const response = await fetch("/api/v1/interviews/generation", { method: "POST" });
        if (!active) return;
        const body = (await response.json().catch(() => null)) as
          | { id?: string; url?: string; token?: string; error?: { message?: string } }
          | null;
        // Cleanup may have finished during the body read; a stale setup must
        // not create or take ownership of a room (Leave/unmount would then
        // target the wrong room and leave the active one publishing).
        if (!active) return;
        if (!response.ok || !body?.id || !body?.url || !body?.token) {
          if (!active) return;
          setError(body?.error?.message ?? "Voice generation is not available right now.");
          setStatus("error");
          return;
        }
        const room = new Room({ adaptiveStream: true, dynacast: true });
        roomRef.current = room;
        room.on(RoomEvent.TrackSubscribed, (track) => {
          if (track.kind === Track.Kind.Audio) {
            const element = track.attach();
            audioRef.current?.appendChild(element);
          }
        });
        room.on(RoomEvent.TrackUnsubscribed, (track) => {
          track.detach().forEach((element) => element.remove());
        });
        room.on(RoomEvent.ParticipantConnected, () => {
          agentPresentRef.current = true;
          if (active) {
            setAgentPresent(true);
            clearJoinNotices();
          }
        });
        room.on(RoomEvent.ParticipantDisconnected, () => {
          agentPresentRef.current = false;
          if (active) setAgentPresent(false);
        });
        room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
          if (!active) return;
          const local = room.localParticipant.identity;
          setIsAgentSpeaking(speakers.some((speaker) => speaker.identity !== local));
          setIsUserSpeaking(speakers.some((speaker) => speaker.identity === local));
        });
        // Data-channel captions are keyed by the worker's stable `itemId` so a
        // retraction (empty final) clears only that abandoned draft and its
        // cached planner text — never an unrelated draft or spoken line.
        const captionsByItem: Record<string, TrackedCaption> = {};
        let captionSequence = 0;
        // Ownership is tracked across BOTH caption sources. The native LiveKit
        // text stream and legacy (item-less) frames write `liveCaption` without
        // entering `captionsByItem`, so a retraction must never recompute the
        // panel from items alone and wipe an unrelated line.
        let nativeCaption: { owner: string; speaker: CaptionSpeaker; text: string } | null = null;
        let legacyCaption: { speaker: CaptionSpeaker; text: string } | null = null;
        let liveOwner: string | null = null;
        const refreshCaptions = () => {
          let latest: TrackedCaption | null = null;
          let latestId: string | null = null;
          let latestPlanner: TrackedCaption | null = null;
          for (const [itemId, frame] of Object.entries(captionsByItem)) {
            if (frame.text.length === 0) continue;
            if (!latest || frame.sequence > latest.sequence) {
              latest = frame;
              latestId = itemId;
            }
            if (
              frame.speaker === "agent" &&
              (!latestPlanner || frame.sequence > latestPlanner.sequence)
            ) {
              latestPlanner = frame;
            }
          }
          setLastPlannerCaption(latestPlanner ? latestPlanner.text : null);

          // A caption owned by the native stream is unaffected by item traffic:
          // only that stream's next delta (or its cancellation) replaces it.
          if (liveOwner && nativeCaption && liveOwner === nativeCaption.owner) {
            setLiveCaption({ speaker: nativeCaption.speaker, text: nativeCaption.text });
            return;
          }
          if (liveOwner === "legacy" && legacyCaption) {
            setLiveCaption(legacyCaption);
            return;
          }
          if (liveOwner?.startsWith("item:")) {
            const owned = captionsByItem[liveOwner.slice("item:".length)];
            if (owned && owned.text.length > 0) {
              setLiveCaption({ speaker: owned.speaker, text: owned.text });
              return;
            }
          }
          // The owner was retracted (or never keyed): fall back to the newest
          // remaining item, then the native stream, then nothing.
          if (latest && latestId) {
            liveOwner = `item:${latestId}`;
            setLiveCaption({ speaker: latest.speaker, text: latest.text });
            return;
          }
          if (nativeCaption && nativeCaption.text.length > 0) {
            liveOwner = nativeCaption.owner;
            setLiveCaption({ speaker: nativeCaption.speaker, text: nativeCaption.text });
            return;
          }
          liveOwner = null;
          setLiveCaption(null);
        };

        // LiveKit Agents publishes transcriptions on the `lk.transcription`
        // text stream, synchronised with audio playback. Consume the deltas so
        // the candidate sees words as they are spoken, not only final lines.
        room.registerTextStreamHandler(LK_TRANSCRIPTION_TOPIC, async (reader, info) => {
          const speaker = (info.identity || "").startsWith("candidate") ? "candidate" : "agent";
          const owner = `native:${info.identity || "unknown"}:${++captionSequence}`;
          // Keep this stream's text local: the data-channel handler may write a
          // complete caption between deltas, and appending to that caption
          // would duplicate the words already shown. Each delta claims ownership
          // of the live caption so an unrelated item retraction cannot clear it.
          let buffer = "";
          try {
            for await (const delta of reader) {
              if (!active) break;
              buffer = (buffer + delta).slice(-2000);
              nativeCaption = { owner, speaker, text: buffer };
              liveOwner = owner;
              setLiveCaption({ speaker, text: buffer });
            }
          } catch {
            // A cancelled stream is normal when the agent changes turns.
          }
        });
        room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
          if (!active || topic !== CAPTION_TOPIC) return;
          try {
            const parsed = JSON.parse(new TextDecoder().decode(payload)) as {
              speaker?: string;
              itemId?: string;
              text?: string;
              isFinal?: boolean;
              revision?: number;
              done?: boolean;
            };
            // PR #14 closes the call only after the worker's done caption;
            // PR #13's type guard keeps malformed packets out of the panel.
            if (parsed.done) {
              finishGeneration();
              return;
            }
            if (
              (parsed.speaker !== "agent" && parsed.speaker !== "candidate") ||
              typeof parsed.text !== "string"
            ) return;
            const speaker = parsed.speaker;
            const text = parsed.text;
            // A missing/invalid revision is "no ordering signal", never an
            // invitation to trust transport arrival order for a correction.
            const revision =
              typeof parsed.revision === "number" &&
              Number.isSafeInteger(parsed.revision) &&
              parsed.revision >= 0
                ? parsed.revision
                : undefined;
            const itemId =
              typeof parsed.itemId === "string" && parsed.itemId.length > 0
                ? parsed.itemId
                : null;
            const isFinal = parsed.isFinal === true;

            // Older workers omit itemId: keep their original display behaviour.
            if (!itemId) {
              if (text.length > 0) {
                legacyCaption = { speaker, text };
                liveOwner = "legacy";
                setLiveCaption({ speaker, text });
                if (speaker === "agent") setLastPlannerCaption(text);
              }
              return;
            }

            const previous = captionsByItem[itemId];
            if (previous) {
              // A late draft must never overwrite a final or a retraction.
              if (previous.isFinal && !isFinal) return;
              if (
                revision !== undefined &&
                previous.revision !== undefined &&
                revision < previous.revision
              ) return; // stale content order
              if (
                !isFinal &&
                text.length < previous.text.length &&
                !(
                  revision !== undefined &&
                  previous.revision !== undefined &&
                  revision > previous.revision
                )
              ) return; // shorter correction without a newer revision
            }

            captionsByItem[itemId] = {
              speaker,
              text,
              isFinal,
              revision,
              sequence: ++captionSequence,
            };
            if (text.length > 0) liveOwner = `item:${itemId}`;
            // An empty final is the worker's retraction of an abandoned draft:
            // recompute from the remaining items so only that draft and its
            // cached planner text disappear. A caption currently owned by
            // another item or by the native stream is preserved.
            refreshCaptions();
          } catch {
            // Ignore malformed data messages; they never affect the call.
          }
        });
        room.on(RoomEvent.Reconnecting, () => {
          if (active) setStatus((current) => (current === "completed" ? current : "reconnecting"));
        });
        room.on(RoomEvent.Reconnected, () => {
          if (active) setStatus((current) => (current === "completed" ? current : "connected"));
        });
        room.on(RoomEvent.Disconnected, () => {
          if (active) setStatus((current) => (current === "completed" ? current : "error"));
        });
        if (active) {
          setGenerationId(body.id);
          setStatus("connecting");
        }
        await room.connect(body.url, body.token);
        // Cleanup may have run while the connection was being negotiated; a
        // cancelled startup must not leave this room connected or publishing.
        if (!active) {
          void room.disconnect();
          return;
        }
        // Participants already in the room never emit ParticipantConnected.
        const earlyParticipant = [...room.remoteParticipants.values()].some(
          (participant) => participant.identity !== room.localParticipant.identity,
        );
        if (earlyParticipant) {
          agentPresentRef.current = true;
          if (active) {
            setAgentPresent(true);
            clearJoinNotices();
          }
        }
        // Browser mute is applied before any publication exists; the helper
        // then re-reads the intent after each async boundary, so a Mute click
        // while publication is pending cannot leave audio flowing.
        setBrowserMicEnabled(room, !mutedRef.current);
        const published = await applyLatestMuteIntent(
          room.localParticipant,
          () => mutedRef.current,
        );
        if (!active) {
          void room.disconnect();
          return;
        }
        if (!published && active) {
          mutedRef.current = true;
          setMuted(true);
          setError("Microphone unavailable — the AI interviewer cannot hear you.");
        }
        setBrowserMicEnabled(room, !mutedRef.current);
        // Polling may already have completed the generation while startup was
        // awaiting the room; never regress that terminal status.
        if (active) setStatus((current) => (current === "completed" ? current : "connected"));
      } catch {
        if (active) {
          setError("The voice generation room could not be reached.");
          setStatus((current) => (current === "completed" ? current : "error"));
        }
      }
    }
    queueMicrotask(() => void start());
    return () => {
      active = false;
      void roomRef.current?.disconnect();
      roomRef.current = null;
    };
  }, [finishGeneration]);

  // A finished planner restored from bfcache would keep the old confirmation.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    if (!generationId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    async function poll() {
      let finished = false;
      try {
        const response = await fetch(
          `/api/v1/interviews/generation/${encodeURIComponent(generationId!)}`,
          { cache: "no-store" },
        );
        if (!response.ok || !active) return;
        const data = (await response.json()) as GenerationState;
        if (!active) return;
        setGeneration(data);
        // A failed dispatch leaves the generation "collecting" forever, so
        // warn after a generous grace period for cloud-agent cold starts.
        // It only fires when the planner never joined (a cold start or
        // data-channel captions do not trigger it) and is advisory only: the
        // status, room and Leave button are untouched, and it fires once.
        if (
          data.status === "collecting" &&
          !agentPresentRef.current &&
          !noAgentWarningRef.current &&
          Date.now() - startedAtRef.current > 90_000
        ) {
          noAgentWarningRef.current = true;
          setError(NO_AGENT_WARNING);
        }
        if (data.status === "completed" && data.invitationPath && !finishedRef.current) {
          // Stop this poll chain (PR #13) and guard the one-shot closing-line
          // wait against repeated polls (PR #14).
          finished = true;
          finishedRef.current = true;
          setStatus("completed");
          // Do NOT disconnect yet: the worker posts this status BEFORE it
          // speaks the closing line. Wait for the agent's done caption (or a
          // safety timeout for older workers) so the candidate hears it.
          setTimeout(() => finishGeneration(), 12000);
        }
      } catch {
        // Transient poll failure: the next tick retries.
      } finally {
        // Chain the next poll only after this one settles: no overlapping
        // requests, and no polling once the generation is completed.
        if (active && !finished) timer = setTimeout(() => void poll(), 2000);
      }
    }
    void poll();
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [generationId, router, finishGeneration]);

  async function toggleMute() {
    const participant = roomRef.current?.localParticipant;
    const next = !mutedRef.current;
    setBrowserMicEnabled(roomRef.current, !next);
    mutedRef.current = next;
    setMuted(next);
    if (!participant) return;
    try {
      await participant.setMicrophoneEnabled(!next);
    } catch {
      mutedRef.current = true;
      setMuted(true);
      setBrowserMicEnabled(roomRef.current, false);
    }
  }

  async function confirm(config: ConfirmableConfig) {
    if (!generationId) return;
    const response = await fetch(
      `/api/v1/interviews/generation/${encodeURIComponent(generationId)}/confirm`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      },
    );
    const body = (await response.json().catch(() => null)) as
      | { invitationPath?: string; sessionId?: string; error?: { message?: string } }
      | null;
    if (!response.ok || !body?.invitationPath || !body?.sessionId) {
      throw new Error(body?.error?.message ?? "Could not confirm the interview.");
    }
    // Confirming only applies the details; the decision lives on its own
    // ready page (PR #14). PR #13's inline waiting-room push and the removed
    // module-level gate are superseded.
    router.push(`/dashboard/interview/${body.sessionId}/ready`);
  }

  function repeatLast() {
    // Repeat planner speech only. The persisted caption may be a candidate
    // answer, and the live transcription stream can hold the only planner
    // line before persistence catches up; never fall back to candidate text.
    const streamText = liveCaption?.speaker === "agent" ? liveCaption.text : null;
    const persisted = generation?.caption?.speaker === "agent" ? generation.caption.text : null;
    const text = lastPlannerCaption ?? streamText ?? persisted;
    if (!text || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const utterance = new SpeechSynthesisUtterance(text);
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utterance);
  }

  /**
   * Typed planning answer. LiveKit requires the room participant identity for
   * authorship; the minted candidate token owns that identity, so no separate
   * credential is sent. The worker validates the same packet before it feeds
   * the text to the planner session.
   */
  function sendTyped(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = typedDraft;
    const text = submitted.trim();
    if (!text || status === "completed" || callFinished) return;
    const room = roomRef.current;
    if (!room || !agentPresentRef.current) {
      // Reliable data packets are not buffered for an absent receiver: keep
      // the draft and say why it was not sent instead of dropping it silently.
      setError(TYPED_NOT_READY_NOTICE);
      return;
    }
    void room.localParticipant
      .publishData(new TextEncoder().encode(JSON.stringify({ text })), {
        topic: TYPED_TURN_TOPIC,
        reliable: true,
      })
      .then(() => {
        // Only clear the exact text that was published: a newer edit made
        // while publication was pending must survive, and a failure never
        // clears the draft (the candidate can retry).
        setTypedDraft((current) => (current === submitted ? "" : current));
      })
      .catch(() => setError("Your answer could not be sent. Try again."));
  }

  function leave() {
    void roomRef.current?.disconnect();
    router.push("/dashboard");
  }

  const caption = liveCaption?.text ?? generation?.caption?.text ??
    (status === "connected" && !agentPresent
      ? "Connected. Waiting for the AI interviewer to join…"
      : status === "connected"
        ? "The AI interviewer is ready. It will ask the first question shortly."
        : "The AI interviewer will speak shortly. Tell it about the interview you want to practise.");

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">Interview generation</h1>
          <p className="mt-1 text-xs text-ink-muted">
            {status === "connected"
              ? agentPresent
                ? "Connected — answer the interviewer's questions."
                : "Connected — waiting for the AI interviewer to join."
              : status === "connecting" ? "Connecting…"
                : status === "reconnecting" ? "Reconnecting…"
                  : status === "completed" ? "Your interview is ready."
                    : status === "error" ? "Could not start interview generation."
                      : "Starting interview generation…"}
          </p>
        </div>
        <button type="button" onClick={leave} className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white">
          <PhoneOff className="h-4 w-4" aria-hidden /> Leave
        </button>
      </section>

      {status === "completed" && callFinished && generation?.config ? (
        <GenerationConfirmation
          config={generation.config}
          onConfirm={confirm}
          onStartOver={() => {
            void roomRef.current?.disconnect();
            window.location.reload();
          }}
        />
      ) : (
        <>
          <VoiceRoomPanels
            isAgentSpeaking={isAgentSpeaking}
            isUserSpeaking={isUserSpeaking}
            muted={muted}
            caption={caption}
            onToggleMute={() => void toggleMute()}
            showMicControl={false}
            agentTitle="AI Interviewer"
            agentState={isAgentSpeaking ? "Speaking" : status === "connected" ? "Listening" : "Not connected"}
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
            <form onSubmit={sendTyped} className="flex min-w-0 flex-1 items-center gap-2">
              <input
                value={typedDraft}
                onChange={(event) => setTypedDraft(event.target.value)}
                maxLength={TYPED_TURN_MAX_CHARS}
                aria-label="Type your answer to the AI interviewer"
                placeholder="Or type your answer…"
                className="h-11 min-w-0 flex-1 rounded-full border border-line bg-raised px-5 text-sm text-ink outline-none placeholder:text-ink-muted focus:border-emerald-400/70"
              />
              <button
                type="submit"
                disabled={!typedDraft.trim() || status === "completed" || callFinished}
                className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full border border-line px-5 text-sm text-ink-soft disabled:cursor-not-allowed disabled:opacity-60">
                <Send className="h-4 w-4" aria-hidden /> Send
              </button>
            </form>
            <button
              type="button"
              onClick={repeatLast}
              aria-label="Repeat the last question"
              className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-line text-ink-soft">
              {status === "starting" || status === "connecting" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <RotateCcw className="h-4 w-4" aria-hidden />}
            </button>
          </div>
        </>
      )}
      <div ref={audioRef} aria-hidden />
      {error ? <p className="text-sm text-red-400" role="alert">{error}</p> : null}
    </div>
  );
}
