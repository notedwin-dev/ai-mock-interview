"use client";

/**
 * @deprecated Superseded by the shared conversation core: `useConversationRoom`
 * with the realtime adapter, rendered through `ConversationShell`. Kept
 * temporarily as a reference implementation for the behaviour it encoded
 * (caption retraction, transcript reconciliation, worker completion). Nothing in
 * the app imports it any more; its own tests still exercise it. Do not add
 * features here - fix the core instead.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, PhoneOff, RotateCcw } from "lucide-react";
import { Room, RoomEvent, Track } from "livekit-client";
import {
  GenerationConfirmation,
  type ConfirmableConfig,
} from "@/components/interview/GenerationConfirmation";
import type {
  VoiceRoomShellOverlay,
  VoiceRoomShellProps,
} from "@/components/interview/VoiceRoomShell";
import type { TranscriptLine } from "@/components/interview/VoiceRoomPanels";
import {
  applyCaptionLine,
  captionTranscriptLines,
  commitActiveCaption,
  conversationLines as realtimeConversationLines,
  emptyCaptionConversation,
  retractCaptionLine,
  type CaptionConversationState,
} from "@/lib/interview/caption-conversation";
import { setBrowserMicEnabled } from "@/lib/interview/livekit-mic";
import { CAPTION_TOPIC } from "@/lib/interview/generation-contract.mjs";
import { LK_TRANSCRIPTION_TOPIC, TYPED_TURN_TOPIC } from "@/lib/utils/constants";
import { applyLatestMuteIntent, micFailureIsCurrent } from "@/lib/interview/mute-intent";
import { shouldReloadRestoredPlanner } from "@/lib/interview/planner/page-restore";
import {
  applyTrackedCaption,
  latestPlannerCaption,
  parseCaptionPacket,
  selectLiveCaption,
  type CaptionSpeaker,
  type LegacyCaption,
  type NativeCaption,
  type TrackedCaption,
} from "@/lib/interview/planner/realtime-captions";
import { selectRepeatText } from "@/lib/interview/planner/transcript-lines";

/**
 * Realtime planner adapter: the same two-panel shape as the live room, but the
 * conversation plans the interview instead of running it. Powered by the
 * Gemini Live + LiveKit stack already in use.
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

type LiveCaption = { speaker: "agent" | "candidate"; text: string };

/**
 * Pure transcript view for the planner. The panels show the two newest lines
 * and the overlay shows the whole conversation, matching the composed planner.
 * Exported so its shape can be asserted without a DOM test environment.
 */
export function realtimePlannerTranscriptView(input: {
  conversation: CaptionConversationState;
  open: boolean;
  onToggle: () => void;
}): { transcriptLines: TranscriptLine[]; overlay: VoiceRoomShellOverlay } {
  const lines = realtimeConversationLines(input.conversation);
  const labelled = captionTranscriptLines(lines, "AI Interviewer");
  return {
    transcriptLines: labelled.slice(-2),
    overlay: {
      open: input.open,
      onToggle: input.onToggle,
      headingId: "live-transcript-heading",
      emptyMessage: "The conversation will appear here as it happens.",
      children:
        lines.length === 0 ? undefined : (
          <div className="flex flex-col gap-2">
            {labelled.map((line, index) => (
              <div
                key={`${line.speaker}-${index}`}
                className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${
                  line.speaker === "You"
                    ? "self-end bg-emerald-400/15 text-ink"
                    : "self-start bg-raised text-ink-soft"
                }`}
              >
                <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">
                  {line.speaker}
                </span>
                {line.text}
              </div>
            ))}
          </div>
        ),
    },
  };
}

export interface CompletedPollPlan {
  /** The poll chain stops after a terminal generation status. */
  stopPolling: boolean;
  /** Never commit the still-streaming closing caption on a status poll. */
  commitActiveLine: boolean;
  /** Safety wait for the worker's closing caption before disconnecting. */
  startFinishTimer: boolean;
}

/**
 * Completion is signalled before the worker streams its closing line, so a
 * poll must not commit the active caption: doing so freezes a prefix such as
 * "Your interview" as its own turn before the next delta completes it. The
 * done packet (or the safety timeout) commits the finished line instead.
 */
export function completedPollPlan(
  status: string,
  invitationPath: string | null,
): CompletedPollPlan | null {
  if (status !== "completed" || !invitationPath) return null;
  return { stopPolling: true, commitActiveLine: false, startFinishTimer: true };
}

export function useRealtimePlanner(): VoiceRoomShellProps {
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
  const callFinishedRef = useRef(false);
  // The 12s safety wait for the closing line is owned here so Leave/unmount can
  // cancel it and it can never fire twice.
  const finishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  // Sequence of mute toggles, so a stale rejection cannot overwrite a newer
  // successful intent.
  const muteToggleRef = useRef(0);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [isUserSpeaking, setIsUserSpeaking] = useState(false);
  const [liveCaption, setLiveCaption] = useState<LiveCaption | null>(null);
  // Append-only conversation: a speaker change or a final caption commits the
  // line that was on screen, so the panels and overlay keep every turn.
  const [conversation, setConversation] =
    useState<CaptionConversationState>(emptyCaptionConversation);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  // The planner's latest spoken line, kept separately from persisted
  // candidate captions so Repeat works before any answer has been stored.
  const [lastPlannerCaption, setLastPlannerCaption] = useState<string | null>(null);
  const [agentPresent, setAgentPresent] = useState(false);
  const [typedDraft, setTypedDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  /** Commit the line on screen when the worker marks it final or the run ends. */
  const commitActiveLine = useCallback(() => {
    setConversation((current) => commitActiveCaption(current));
  }, []);

  /** Close the voice call once the agent's closing TTS has finished.
   *  Declared before the data-channel handler that calls it: the rule forbids
   *  reading a later function declaration from an effect closure. */
  const finishGeneration = useCallback(() => {
    if (finishTimerRef.current !== null) {
      clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
    // The done caption and the safety timer can race; only the first one owns
    // the terminal transition.
    if (callFinishedRef.current) return;
    callFinishedRef.current = true;
    // The safety timeout is the last chance to keep the closing line: commit
    // it here, immediately before disconnecting, never on a status poll.
    commitActiveLine();
    void roomRef.current?.disconnect();
    setCallFinished(true);
  }, [commitActiveLine]);

  /**
   * Every caption source (native stream, legacy packet, tracked item) writes
   * through here so the conversation commits the previous line when the
   * speaker changes. The live caption string stays available for `repeatLast`.
   */
  const showCaption = useCallback((caption: LiveCaption, itemId?: string) => {
    setConversation((current) =>
      applyCaptionLine(current, itemId === undefined ? caption : { ...caption, itemId }),
    );
    setLiveCaption(caption);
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
        let captionsByItem: Record<string, TrackedCaption> = {};
        let captionSequence = 0;
        // Ownership is tracked across BOTH caption sources. The native LiveKit
        // text stream and legacy (item-less) frames write `liveCaption` without
        // entering `captionsByItem`, so a retraction must never recompute the
        // panel from items alone and wipe an unrelated line.
        let nativeCaption: NativeCaption | null = null;
        let legacyCaption: LegacyCaption | null = null;
        let liveOwner: string | null = null;
        const refreshCaptions = (retractedItemId?: string) => {
          setLastPlannerCaption(latestPlannerCaption(captionsByItem));
          if (retractedItemId !== undefined) {
            // A retraction is not a speaker change: clear only the abandoned
            // item, never commit its draft or re-append a fallback caption.
            if (liveOwner === `item:${retractedItemId}`) {
              liveOwner = null;
              setLiveCaption(null);
            }
            setConversation((current) => retractCaptionLine(current, retractedItemId));
            return null;
          }
          const selection = selectLiveCaption({
            items: captionsByItem,
            liveOwner,
            nativeCaption,
            legacyCaption,
          });
          liveOwner = selection.owner;
          if (selection.caption) {
            showCaption(
              selection.caption,
              selection.owner?.startsWith("item:")
                ? selection.owner.slice("item:".length)
                : undefined,
            );
          } else {
            // Nothing is left to display and no item owns the line: drop the
            // active line too, but never touch the committed conversation.
            setLiveCaption(null);
            setConversation((current) => ({ ...current, active: null }));
          }
          return selection;
        };

        // LiveKit Agents publishes transcriptions on the `lk.transcription`
        // text stream, synchronised with audio playback. Consume the deltas so
        // the candidate sees words as they are spoken, not only final lines.
        room.registerTextStreamHandler(LK_TRANSCRIPTION_TOPIC, async (reader, info) => {
          const speaker: CaptionSpeaker = (info.identity || "").startsWith("candidate")
            ? "candidate"
            : "agent";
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
              showCaption({ speaker, text: buffer });
            }
          } catch {
            // A cancelled stream is normal when the agent changes turns.
          }
        });
        room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
          if (!active || topic !== CAPTION_TOPIC) return;
          try {
            const parsed = parseCaptionPacket(
              JSON.parse(new TextDecoder().decode(payload)),
            );
            // PR #14 closes the call only after the worker's done caption;
            // PR #13's type guard keeps malformed packets out of the panel.
            if (parsed.kind === "done") {
              // The closing line is final even if no caption frame said so.
              commitActiveLine();
              finishGeneration();
              return;
            }
            if (parsed.kind === "invalid") return;
            const { packet } = parsed;

            // Older workers omit itemId: keep their original display behaviour.
            if (!packet.itemId) {
              if (packet.text.length > 0) {
                legacyCaption = { speaker: packet.speaker, text: packet.text };
                liveOwner = "legacy";
                showCaption({ speaker: packet.speaker, text: packet.text });
                if (packet.speaker === "agent") setLastPlannerCaption(packet.text);
              }
              if (packet.isFinal && packet.text.length > 0) commitActiveLine();
              return;
            }

            const next = applyTrackedCaption(captionsByItem, {
              speaker: packet.speaker,
              itemId: packet.itemId,
              text: packet.text,
              isFinal: packet.isFinal,
              revision: packet.revision,
              sequence: ++captionSequence,
            });
            // A rejected frame leaves the store (and its live line) untouched.
            if (next === captionsByItem) return;
            captionsByItem = next;
            if (packet.text.length > 0) liveOwner = `item:${packet.itemId}`;
            // An empty final is the worker's retraction of an abandoned draft:
            // recompute from the remaining items so only that draft and its
            // cached planner text disappear. A caption currently owned by
            // another item or by the native stream is preserved.
            const retracted = packet.isFinal && packet.text.length === 0;
            const selection = refreshCaptions(retracted ? packet.itemId : undefined);
            // Commit only the line actually on screen: if another source owns
            // the live line, its own final (or the speaker change) commits it.
            if (
              !retracted &&
              selection &&
              packet.isFinal &&
              selection.caption &&
              selection.caption.speaker === packet.speaker &&
              selection.caption.text === packet.text
            ) {
              commitActiveLine();
            }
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
        // A Mute/Unmute click can land while this startup publication is
        // pending. That newer toggle owns the microphone state and its own
        // error handling; a stale failure must not force mute or claim the
        // microphone is unavailable after a successful Unmute.
        const startupToggle = muteToggleRef.current;
        const published = await applyLatestMuteIntent(
          room.localParticipant,
          () => mutedRef.current,
        );
        if (!active) {
          void room.disconnect();
          return;
        }
        if (!published && micFailureIsCurrent(startupToggle, muteToggleRef.current)) {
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
  }, [finishGeneration, showCaption, commitActiveLine]);

  // A finished planner restored from bfcache would keep the old confirmation.
  // An unfinished planner keeps its typed draft and in-flight generation.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (
        shouldReloadRestoredPlanner({
          persisted: event.persisted,
          finished: finishedRef.current || callFinishedRef.current,
        })
      ) {
        window.location.reload();
      }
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
        const plan = finishedRef.current
          ? null
          : completedPollPlan(data.status, data.invitationPath);
        if (plan) {
          // Stop this poll chain (PR #13) and guard the one-shot closing-line
          // wait against repeated polls (PR #14).
          finished = plan.stopPolling;
          finishedRef.current = true;
          setStatus("completed");
          // The worker posts this status BEFORE it speaks the closing line, so
          // a poll must not commit the active prefix. The done packet or the
          // safety timeout commits the finished line.
          if (plan.commitActiveLine) commitActiveLine();
          // Do NOT disconnect yet: wait for the agent's done caption (or a
          // safety timeout for older workers) so the candidate hears it.
          if (plan.startFinishTimer && finishTimerRef.current === null) {
            finishTimerRef.current = setTimeout(() => finishGeneration(), 12000);
          }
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
      if (finishTimerRef.current !== null) {
        clearTimeout(finishTimerRef.current);
        finishTimerRef.current = null;
      }
    };
  }, [generationId, router, finishGeneration, commitActiveLine]);

  async function toggleMute() {
    const participant = roomRef.current?.localParticipant;
    const toggle = ++muteToggleRef.current;
    const next = !mutedRef.current;
    setBrowserMicEnabled(roomRef.current, !next);
    mutedRef.current = next;
    setMuted(next);
    if (!participant) return;
    // Converge on the newest intent: each await can be overtaken by another
    // toggle, and a stale rejection must not clobber a newer successful one.
    const published = await applyLatestMuteIntent(participant, () => mutedRef.current);
    if (!published) {
      if (toggle !== muteToggleRef.current) return;
      mutedRef.current = true;
      setMuted(true);
      setBrowserMicEnabled(roomRef.current, false);
      setError("Microphone unavailable — the AI interviewer cannot hear you.");
      return;
    }
    if (toggle !== muteToggleRef.current) return;
    const actual = !participant.isMicrophoneEnabled;
    mutedRef.current = actual;
    setMuted(actual);
    setBrowserMicEnabled(roomRef.current, !actual);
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
    const text = selectRepeatText({
      lastPlannerCaption,
      liveCaption,
      persistedCaption: generation?.caption ?? null,
    });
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
  function sendTyped() {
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
    if (finishTimerRef.current !== null) {
      clearTimeout(finishTimerRef.current);
      finishTimerRef.current = null;
    }
    void roomRef.current?.disconnect();
    router.push("/dashboard");
  }

  const caption = liveCaption?.text ?? generation?.caption?.text ??
    (status === "connected" && !agentPresent
      ? "Connected. Waiting for the AI interviewer to join…"
      : status === "connected"
        ? "The AI interviewer is ready. It will ask the first question shortly."
        : "The AI interviewer will speak shortly. Tell it about the interview you want to practise.");

  const { transcriptLines, overlay } = realtimePlannerTranscriptView({
    conversation,
    open: transcriptOpen,
    onToggle: () => setTranscriptOpen((open) => !open),
  });

  return {
    title: "Interview generation",
    subtitle:
      status === "connected"
        ? agentPresent
          ? "Connected — answer the interviewer's questions."
          : "Connected — waiting for the AI interviewer to join."
        : status === "connecting" ? "Connecting…"
          : status === "reconnecting" ? "Reconnecting…"
            : status === "completed" ? "Your interview is ready."
              : status === "error" ? "Could not start interview generation."
                : "Starting interview generation…",
    headerActions: (
      <button
        type="button"
        onClick={leave}
        className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white"
      >
        <PhoneOff className="h-4 w-4" aria-hidden /> Leave
      </button>
    ),
    isAgentSpeaking,
    isUserSpeaking,
    muted,
    caption,
    // Only override the legacy status caption once a real turn exists, so the
    // pre-conversation guidance is unchanged.
    transcriptLines: transcriptLines.length > 0 ? transcriptLines : undefined,
    overlay,
    onToggleMute: () => void toggleMute(),
    agentState: isAgentSpeaking ? "Speaking" : status === "connected" ? "Listening" : "Not connected",
    micActive: !muted,
    typed: {
      value: typedDraft,
      onChange: setTypedDraft,
      onSubmit: sendTyped,
      maxLength: TYPED_TURN_MAX_CHARS,
      ariaLabel: "Type your answer to the AI interviewer",
      submitDisabled: !typedDraft.trim() || status === "completed" || callFinished,
    },
    controlsExtra: (
      <button
        type="button"
        onClick={repeatLast}
        aria-label="Repeat the last question"
        className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-line text-ink-soft"
      >
        {status === "starting" || status === "connecting" ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
        ) : (
          <RotateCcw className="h-4 w-4" aria-hidden />
        )}
      </button>
    ),
    confirmation:
      status === "completed" && callFinished && generation?.config ? (
        <GenerationConfirmation
          config={generation.config}
          onConfirm={confirm}
          onStartOver={() => {
            void roomRef.current?.disconnect();
            window.location.reload();
          }}
        />
      ) : undefined,
    audioHostRef: audioRef,
    error,
  };
}
