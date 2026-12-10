"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { PhoneOff } from "lucide-react";
import type { RuntimeMode } from "@/lib/providers/config";
import type {
  ConversationAdapter,
  ConversationStatus,
} from "@/lib/interview/conversation/contract";
import {
  ComposedTransportError,
  createComposedAdapter,
} from "@/lib/interview/conversation/adapters/composed";
import {
  createRealtimeAdapter,
  type RealtimeRoom,
} from "@/lib/interview/conversation/adapters/realtime";
import { createPlannerComposedTransport } from "@/lib/interview/conversation/transports/planner-composed";
import { readStoredDevicePreferences } from "@/lib/interview/device-preferences";
import { createLiveKitRoom } from "@/lib/interview/conversation/transports/livekit-room";
import { plannerScript } from "@/lib/interview/conversation/script";
import {
  AudioPlaybackNotice,
  useAudioPlaybackControl,
} from "@/components/interview/conversation/audio-playback";
import { ConversationShell } from "@/components/interview/conversation/ConversationShell";
import { useConversationRoom } from "@/components/interview/conversation/use-conversation-room";
import { GenerationConfirmation } from "@/components/interview/GenerationConfirmation";
import type { ConfirmableConfig } from "@/components/interview/GenerationConfirmation";
import {
  completeComposedGeneration,
  startComposedGeneration,
  type AgentResult,
} from "@/lib/interview/planner/composed-turn";

export interface PlannerRoomProps {
  mode: RuntimeMode;
  /**
   * The account display name, when the page has it. The transports own the
   * spoken greeting, so this only feeds the shared script.
   */
  candidateName?: string | null;
}

interface PlannerBoot {
  adapter: ConversationAdapter;
  /**
   * The realtime room behind the adapter, for page-level affordances that read
   * the transport directly (blocked audio playback). Null for composed.
   */
  realtimeRoom: RealtimeRoom | null;
  /** The generation record this planner is bound to, once it exists. */
  generationId: () => string | null;
  /** Persist the finished plan; a no-op when the transport owns the save. */
  complete: () => Promise<void>;
  /**
   * Waiting-room choices that carry into the room: the microphone capture and
   * level pulse use the same device, and the mic can start already on.
   */
  micDeviceId: string | null;
  initialMicOn: boolean;
}

/** A loaded plan, kept together with the generation it belongs to. */
export interface PlanReview {
  generationId: string;
  config: ConfirmableConfig;
}

/**
 * Read one polled plan body without letting an old generation leak into a new
 * one.
 *
 * A rejoin replaces the boot and clears the review state, but a poll from the
 * old boot can already have its response headers and finish reading the body
 * afterwards. The cancellation check must therefore happen after the body
 * await, and the generation id must travel with the config so confirmation
 * posts the plan back to the generation that produced it rather than to
 * whichever generation happens to be current.
 */
export async function readPlanReviewResponse(
  response: Response,
  generationId: string,
  isCancelled: () => boolean,
): Promise<PlanReview | null> {
  const data = (await response.json().catch(() => null)) as {
    status?: string;
    config?: ConfirmableConfig | null;
  } | null;
  if (isCancelled()) return null;
  if (
    !data ||
    (data.status !== "completed" && data.status !== "confirmed") ||
    !data.config
  ) {
    return null;
  }
  return { generationId, config: data.config };
}

/**
 * Whether the review poll must stop instead of waiting for a generation id.
 *
 * A realtime room only mints its generation id after the live-room token
 * succeeds. If that request fails, the room becomes `error` with no id and no
 * record can ever appear for this boot. Polling anyway would spend the whole
 * tick budget and then claim the plan was saved, which is false. Stop and leave
 * the connection error and its rejoin action on screen; a rejoin builds a new
 * boot with a fresh attempt. While the room is still connecting, or once an id
 * exists, the normal wait/poll path applies.
 */
export function shouldAbortPlanPoll(input: {
  mode: RuntimeMode;
  status: ConversationStatus;
  generationId: string | null;
}): boolean {
  return (
    input.mode === "realtime" &&
    input.status === "error" &&
    input.generationId === null
  );
}

function createPlannerBoot(
  mode: RuntimeMode,
  candidateName: string | null,
): PlannerBoot {
  // The waiting room is the only place that picks devices. Both runtimes read
  // the same choices here so the plan call starts on the device the candidate
  // chose, without asking again.
  const devices = readStoredDevicePreferences();
  const micDeviceId = devices?.micId ?? null;
  // Reuse the chosen device, never the interview's unmute choice: the planner is
  // a separate conversation, so it must not start listening because an interview
  // waiting room happened to be unmuted in this tab.
  const initialMicOn = false;
  if (mode === "custom") {
    // The transport reports each turn's structured result here. It is a
    // mutable holder, not page state: completion only needs the latest one.
    const lastResult: { current: AgentResult | null } = { current: null };
    let generationId: string | null = null;
    let generation: Promise<string> | null = null;

    // Started by the adapter's first open, never during render. A failed start
    // clears the promise so the hook's retry can mint a new generation.
    const ensureGenerationId = (): Promise<string> => {
      if (!generation) {
        generation = startComposedGeneration()
          .then((started) => {
            if (!started.ok) {
              throw new ComposedTransportError("start_failed", started.message, true);
            }
            const id = started.data.id;
            if (!id) {
              throw new ComposedTransportError(
                "start_failed",
                "Interview generation could not start.",
                false,
              );
            }
            generationId = id;
            return id;
          })
          .catch((cause: unknown) => {
            generation = null;
            throw cause;
          });
      }
      return generation;
    };

    const transport = createPlannerComposedTransport({
      generationId: ensureGenerationId,
      micDeviceId,
      onResult: (result) => {
        lastResult.current = result;
      },
    });

    return {
      adapter: createComposedAdapter({
        kind: "planner",
        candidateName,
        transport: () => transport,
      }),
      realtimeRoom: null,
      generationId: () => generationId,
      complete: async () => {
        const result = lastResult.current;
        if (!generationId || !result || !result.ready || !result.config) {
          throw new Error("The interview plan is not ready to save yet.");
        }
        const saved = await completeComposedGeneration(generationId, result);
        if (!saved.ok) throw new Error(saved.message);
      },
      micDeviceId,
      initialMicOn,
    };
  }

  const room = createLiveKitRoom({
    surface: "planner",
    candidateName,
    audioCaptureDefaults: micDeviceId ? { deviceId: micDeviceId } : undefined,
  });
  return {
    adapter: createRealtimeAdapter({ kind: "planner", candidateName, room }),
    realtimeRoom: room,
    generationId: () => room.generationId ?? null,
    complete: async () => {
      // The realtime worker owns the save and speaks its own terminal line.
      // Completion from the page is a no-op; the hook waits for the worker.
    },
    micDeviceId,
    initialMicOn,
  };
}

/**
 * Voice-first interview planning room.
 *
 * Both runtimes follow the same path: pick an adapter, read the shared script,
 * then render the shared conversation view. The runtime never changes the JSX.
 */
export function PlannerRoom({ mode, candidateName = null }: PlannerRoomProps) {
  const router = useRouter();

  // Created once per connection attempt. The shared hook treats a new adapter
  // as a new conversation (it resets the view, re-subscribes and restarts), and
  // each composed planner adapter owns one generation record. A candidateName
  // re-render is presentation only, so it must not rebuild the call. The
  // realtime adapter's start is once-only, so a failed join replaces the boot
  // with a fresh adapter and room instead of retrying the old one. The hook
  // disposes the replaced adapter.
  const [boot, setBoot] = useState<PlannerBoot>(() =>
    createPlannerBoot(mode, candidateName),
  );

  const script = useMemo(
    () => plannerScript({ candidateName, complete: boot.complete }),
    [boot, candidateName],
  );

  const view = useConversationRoom({
    adapter: boot.adapter,
    script,
    candidateName,
    initialMicOn: boot.initialMicOn,
    micDeviceId: boot.micDeviceId,
  });

  const audioPlayback = useAudioPlaybackControl(boot.realtimeRoom);

  const [readyReview, setReadyReview] = useState<PlanReview | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);

  /**
   * When the saved plan can appear. A composed planner saves only once the call
   * reaches done. A realtime worker may save the plan and stop without sending
   * a done packet, so its poll starts as soon as the room is active rather than
   * waiting for End, and the review appears without another user action.
   */
  const reviewPhase: "inactive" | "live" | "done" =
    mode === "custom"
      ? view.status === "done"
        ? "done"
        : "inactive"
      : view.status === "idle" || view.status === "connecting"
        ? "inactive"
        : view.status === "done"
          ? "done"
          : "live";

  // A failed token request leaves the room in `error` before any generation
  // exists. There is nothing this boot could later load, so the poll must not
  // start; the shell's connection error and rejoin action remain the path.
  const stopPlanPoll = shouldAbortPlanPoll({
    mode,
    status: view.status,
    generationId: boot.generationId(),
  });

  // The worker owns the realtime save and the browser owns the composed save,
  // but both end in the same record. Read that record so the page can offer the
  // same plan review either way.
  useEffect(() => {
    if (reviewPhase === "inactive" || readyReview || stopPlanPoll) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    // Waiting for End gives the composed save a short window; a live realtime
    // call may last minutes, so its interval is slower and its budget longer.
    const intervalMs = reviewPhase === "done" ? 1000 : 4000;
    const maxAttempts = reviewPhase === "done" ? 15 : 300;

    const poll = async () => {
      attempts += 1;
      const generationId = boot.generationId();
      if (!generationId) {
        // The planner mints the generation during connect; the next tick will
        // have it. Do not spend the whole budget before the room exists.
        if (cancelled) return;
        timer = setTimeout(() => void poll(), intervalMs);
        return;
      }
      try {
        const response = await fetch(
          `/api/v1/interviews/generation/${encodeURIComponent(generationId)}`,
          { cache: "no-store" },
        );
        if (cancelled) return;
        if (response.ok) {
          const review = await readPlanReviewResponse(
            response,
            generationId,
            () => cancelled,
          );
          if (review) {
            setReadyReview(review);
            return;
          }
        }
      } catch {
        // A transient poll failure is retried below.
      }
      if (cancelled) return;
      if (attempts >= maxAttempts) {
        setPlanError(
          "Your plan was saved, but it could not be loaded here. Open your dashboard to continue.",
        );
        return;
      }
      timer = setTimeout(() => void poll(), intervalMs);
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [boot, readyReview, reviewPhase, stopPlanPoll]);

  const confirmPlan = useCallback(
    async (config: ConfirmableConfig) => {
      // Confirm the generation the reviewed plan came from, never whichever
      // boot is current when the button is clicked.
      const generationId = readyReview?.generationId;
      if (!generationId) {
        throw new Error(
          "The interview could not be opened. Reload the page and try again.",
        );
      }
      const response = await fetch(
        `/api/v1/interviews/generation/${encodeURIComponent(generationId)}/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(config),
        },
      );
      const body = (await response.json().catch(() => null)) as {
        sessionId?: string;
        error?: { message?: string };
      } | null;
      if (!response.ok || !body?.sessionId) {
        throw new Error(
          body?.error?.message ?? "The interview could not be opened. Try again.",
        );
      }
      router.push(`/dashboard/interview/${body.sessionId}/ready`);
    },
    [readyReview, router],
  );

  const leave = useCallback(() => {
    router.push("/dashboard");
  }, [router]);

  // A terminal connection failure cannot be recovered by retrying the old
  // adapter, whose start is once-only. Rebuild the planner with a fresh room.
  const rejoin = useCallback(() => {
    if (mode === "custom") return;
    setReadyReview(null);
    setPlanError(null);
    setBoot(createPlannerBoot(mode, candidateName));
  }, [candidateName, mode]);

  // Rejoin is its own signal, not a retry: an accepted typed answer clears the
  // retry action so it cannot be replayed, and the candidate must still be able
  // to reconnect after a disconnect.
  const rejoinAvailable =
    mode === "realtime" && view.status !== "done" && view.rejoinRequired;

  const subtitle = readyReview
    ? "Review the plan before you continue."
    : view.status === "done"
      ? "Your interview plan is ready."
      : view.status === "error"
        ? "The conversation needs your attention."
        : "Talk with your AI interviewer to shape the interview.";

  const confirmation = readyReview ? (
    <GenerationConfirmation config={readyReview.config} onConfirm={confirmPlan} />
  ) : undefined;

  return (
    <ConversationShell
      view={view}
      copy={{
        title: "Interview generation",
        subtitle,
        typedAriaLabel: "Type your answer to the AI interviewer",
        typedPlaceholder: "Or type your answer...",
        typedSubmitVariant: "outline",
        typedSubmitLabel: "Send",
        endedMessage: script.closing,
        overlayTitle: "Live transcription",
        overlayEmpty: "The conversation will appear here as it happens.",
      }}
      extras={{
        headerActions: (
          <button
            type="button"
            onClick={leave}
            className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white"
          >
            <PhoneOff className="h-4 w-4" aria-hidden /> Leave
          </button>
        ),
        confirmation,
        notices:
          planError || audioPlayback.blocked ? (
            <>
              {planError ? (
                <p className="text-sm text-amber-300" role="status">
                  {planError}
                </p>
              ) : null}
              {/* The planner shares the interview transport, so a blocked
                  autoplay needs the same gesture to become audible. */}
              <AudioPlaybackNotice
                blocked={audioPlayback.blocked}
                onStartAudio={audioPlayback.startAudio}
              />
            </>
          ) : null,
        extraAfterError: rejoinAvailable ? (
          <button
            type="button"
            onClick={rejoin}
            className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-ink-soft hover:bg-surface"
          >
            Rejoin the planning room
          </button>
        ) : view.retry ? (
          <button
            type="button"
            onClick={() => view.retry?.()}
            className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-ink-soft hover:bg-surface"
          >
            Try again
          </button>
        ) : undefined,
      }}
    />
  );
}
