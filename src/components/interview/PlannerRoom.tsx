"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, PhoneOff } from "lucide-react";
import type { RuntimeMode } from "@/lib/providers/config";
import type { ConversationAdapter } from "@/lib/interview/conversation/contract";
import {
  COMPOSED_ERROR_FALLBACKS,
  ComposedTransportError,
  createComposedAdapter,
  type ComposedReply,
  type ComposedTransport,
} from "@/lib/interview/conversation/adapters/composed";
import { createRealtimeAdapter } from "@/lib/interview/conversation/adapters/realtime";
import { createPlannerComposedTransport } from "@/lib/interview/conversation/transports/planner-composed";
import { createLiveKitRoom } from "@/lib/interview/conversation/transports/livekit-room";
import { plannerScript } from "@/lib/interview/conversation/script";
import { ConversationShell } from "@/components/interview/conversation/ConversationShell";
import { useConversationRoom } from "@/components/interview/conversation/use-conversation-room";
import type { ConfirmableConfig } from "@/components/interview/GenerationConfirmation";
import {
  completeComposedGeneration,
  postComposedTurn,
  startComposedGeneration,
  type AgentResult,
  type ChatMessage,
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
  /** The generation record this planner is bound to, once it exists. */
  generationId: () => string | null;
  /** Persist the finished plan; a no-op when the transport owns the save. */
  complete: () => Promise<void>;
}

/**
 * The composed transport needs a generation id at construction, but the id is
 * minted by an async request. This bridge starts that request on the first
 * `open` (so it is still mount-time, not render-time) and then delegates every
 * operation to the real `createPlannerComposedTransport`.
 *
 * It also keeps the last validated turn result: the composed transport maps
 * that result to utterances and drops the structured config, but completion
 * still needs the config. Owning `submitTurn` here is the only way to keep the
 * existing save-ahead-of-confirmation flow without changing the shared
 * transport or contract.
 */
function createPlannerComposedBridge(
  ensureGenerationId: () => Promise<string>,
  onResult: (result: AgentResult) => void,
): ComposedTransport {
  let inner: ComposedTransport | null = null;
  let disposed = false;
  let history: ChatMessage[] = [];
  const replies = new Map<string, ComposedReply>();
  const pending = new Map<string, Promise<ComposedReply>>();

  function disposedError(): ComposedTransportError {
    const info = COMPOSED_ERROR_FALLBACKS.disposed;
    return new ComposedTransportError(info.code, info.message, info.retryable);
  }

  async function bind(): Promise<{ generationId: string; transport: ComposedTransport }> {
    if (disposed) throw disposedError();
    const generationId = await ensureGenerationId();
    if (disposed) throw disposedError();
    if (!inner) inner = createPlannerComposedTransport({ generationId });
    return { generationId, transport: inner };
  }

  return {
    async open(input, options) {
      const { transport } = await bind();
      const opening = await transport.open(input, options);
      history = opening.utterances
        .filter((utterance) => utterance.text.trim().length > 0)
        .map((utterance) => ({ role: "agent", content: utterance.text }));
      return opening;
    },

    async submitTurn(input) {
      // The adapter may replay the same commit after a failure. A cached reply
      // keeps the contract's "post exactly once per key" rule.
      const cached = replies.get(input.idempotencyKey);
      if (cached) return cached;
      const inFlight = pending.get(input.idempotencyKey);
      if (inFlight) return inFlight;

      const run = (async (): Promise<ComposedReply> => {
        const { generationId } = await bind();
        const next: ChatMessage[] = [
          ...history,
          { role: "candidate", content: input.text },
        ];
        const response = await postComposedTurn(generationId, next);
        if (!response.ok) {
          throw new ComposedTransportError(
            response.code ?? "turn_failed",
            response.message,
            true,
          );
        }
        const result = response.data.result;
        const reply = result.reply.trim();
        if (!reply) {
          throw new ComposedTransportError(
            "provider_invalid_output",
            "The interviewer did not return a reply.",
            true,
          );
        }
        history = [...next, { role: "agent", content: reply }];
        onResult(result);
        const accepted: ComposedReply = {
          utterances: [{ text: reply }],
          // Match the shared adapter's completion signal: a ready turn with no
          // validated config is not something the page can save.
          endCall: result.ready && result.config !== null,
        };
        replies.set(input.idempotencyKey, accepted);
        return accepted;
      })();

      pending.set(input.idempotencyKey, run);
      try {
        return await run;
      } finally {
        pending.delete(input.idempotencyKey);
      }
    },

    async speak(utterance, options) {
      const { transport } = await bind();
      await transport.speak(utterance, options);
    },

    async startCapture(handlers, options) {
      const { transport } = await bind();
      return transport.startCapture(handlers, options);
    },

    async speakClosing(closing) {
      const { transport } = await bind();
      await transport.speakClosing?.(closing);
    },

    async dispose() {
      disposed = true;
      if (inner) await inner.dispose();
    },
  };
}

function createPlannerBoot(
  mode: RuntimeMode,
  candidateName: string | null,
): PlannerBoot {
  if (mode === "custom") {
    let generationId: string | null = null;
    let generation: Promise<string> | null = null;
    let lastResult: AgentResult | null = null;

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

    const transport = createPlannerComposedBridge(ensureGenerationId, (result) => {
      lastResult = result;
    });

    return {
      adapter: createComposedAdapter({
        kind: "planner",
        candidateName,
        transport: () => transport,
      }),
      generationId: () => generationId,
      complete: async () => {
        const result = lastResult;
        if (!generationId || !result || !result.ready || !result.config) {
          throw new Error("The interview plan is not ready to save yet.");
        }
        const saved = await completeComposedGeneration(generationId, result);
        if (!saved.ok) throw new Error(saved.message);
      },
    };
  }

  const room = createLiveKitRoom({ surface: "planner", candidateName });
  return {
    adapter: createRealtimeAdapter({ kind: "planner", candidateName, room }),
    generationId: () => room.generationId ?? null,
    complete: async () => {
      // The realtime worker owns the save and speaks its own terminal line.
      // Completion from the page is a no-op; the hook waits for the worker.
    },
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

  // Created once for this mount, deliberately. The shared hook treats a new
  // adapter as a new conversation (it resets the view, re-subscribes and
  // restarts), and each composed planner adapter owns one generation record.
  // A candidateName re-render is presentation only, so it must not rebuild the
  // call. The hook disposes this adapter when the component unmounts.
  const [boot] = useState<PlannerBoot>(() => createPlannerBoot(mode, candidateName));

  const script = useMemo(
    () => plannerScript({ candidateName, complete: boot.complete }),
    [boot, candidateName],
  );

  const view = useConversationRoom({
    adapter: boot.adapter,
    script,
    candidateName,
  });

  const [readyConfig, setReadyConfig] = useState<ConfirmableConfig | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // The worker owns the realtime save and the browser owns the composed save,
  // but both end in the same record. Once the call is done, read that record so
  // the page can offer the same plan review either way.
  useEffect(() => {
    if (view.status !== "done" || readyConfig) return;
    const generationId = boot.generationId();
    if (!generationId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const poll = async () => {
      attempts += 1;
      try {
        const response = await fetch(
          `/api/v1/interviews/generation/${encodeURIComponent(generationId)}`,
          { cache: "no-store" },
        );
        if (cancelled) return;
        if (response.ok) {
          const data = (await response.json().catch(() => null)) as {
            status?: string;
            config?: ConfirmableConfig | null;
          } | null;
          if (
            data &&
            (data.status === "completed" || data.status === "confirmed") &&
            data.config
          ) {
            setReadyConfig(data.config);
            return;
          }
        }
      } catch {
        // A transient poll failure is retried below.
      }
      if (cancelled) return;
      if (attempts >= 15) {
        setPlanError(
          "Your plan was saved, but it could not be loaded here. Open your dashboard to continue.",
        );
        return;
      }
      timer = setTimeout(() => void poll(), 1000);
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [boot, readyConfig, view.status]);

  const confirmPlan = useCallback(async () => {
    if (!readyConfig) return;
    const generationId = boot.generationId();
    if (!generationId) {
      setConfirmError("The interview could not be opened. Reload the page and try again.");
      return;
    }
    setConfirming(true);
    setConfirmError(null);
    try {
      const response = await fetch(
        `/api/v1/interviews/generation/${encodeURIComponent(generationId)}/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(readyConfig),
        },
      );
      const body = (await response.json().catch(() => null)) as {
        sessionId?: string;
        error?: { message?: string };
      } | null;
      if (!response.ok || !body?.sessionId) {
        throw new Error(body?.error?.message ?? "The interview could not be opened. Try again.");
      }
      router.push(`/dashboard/interview/${body.sessionId}/ready`);
    } catch (cause) {
      setConfirmError(
        cause instanceof Error && cause.message
          ? cause.message
          : "The interview could not be opened. Try again.",
      );
      setConfirming(false);
    }
  }, [boot, readyConfig, router]);

  const leave = useCallback(() => {
    router.push("/dashboard");
  }, [router]);

  const subtitle = readyConfig
    ? "Review the plan before you continue."
    : view.status === "done"
      ? "Your interview plan is ready."
      : view.status === "error"
        ? "The conversation needs your attention."
        : "Talk with your AI interviewer to shape the interview.";

  const confirmation = readyConfig ? (
    <section className="rounded-3xl border border-line bg-surface p-6">
      <h2 className="font-display text-xl font-semibold text-ink">
        Your interview plan is ready
      </h2>
      <p className="mt-2 text-sm text-ink-muted">{script.closing}</p>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void confirmPlan()}
          disabled={confirming}
          className="inline-flex h-11 items-center gap-2 rounded-full bg-emerald-400 px-6 text-sm font-semibold text-emerald-950 disabled:opacity-60"
        >
          {confirming ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
          Review the plan
        </button>
      </div>
      {confirmError ? (
        <p className="mt-3 text-sm text-red-400" role="alert">
          {confirmError}
        </p>
      ) : null}
    </section>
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
        notices: planError ? (
          <p className="text-sm text-amber-300" role="status">
            {planError}
          </p>
        ) : null,
        extraAfterError: view.retry ? (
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
