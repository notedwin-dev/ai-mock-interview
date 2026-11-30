import Link from "next/link";
import Image from "next/image";
import { AudioLines, Brain, ClipboardCheck, Mic } from "lucide-react";
import type { ProviderConfigSummary } from "@/lib/providers/config";
import {
  CUSTOM_REQUIRED_CAPABILITIES,
  type CustomCapability,
} from "@/lib/interview/runtime";
import illustration from "../../../public/illustration.png";

/**
 * Dashboard hero banner + AI capability strip (reference-design-adapted,
 * round 5). The banner pairs the round-ready headline with the practice
 * illustration and one clear action; the strip below is a STATUS LIST, not a
 * pipeline: it mirrors the candidate's four independently configured AI
 * capabilities (FR-PROVIDER-001..003) with real credential states — never key
 * material (ADR-0005). Honesty rules encoded here:
 *
 * - Custom mode requires ALL THREE interview capabilities — speech
 *   recognition (ASR), interviewer (LLM) and speech output (TTS) — to have a
 *   serving row with a validated credential before a session can launch
 *   (owner decision 2026-11-30). Realtime mode uses its own agent instead.
 * - Speech recognition and speech output are the voice-loop providers, not
 *   the user's microphone or speaker — the wording never suggests a device
 *   check.
 * - The evaluation scorer is configured separately from the interviewer
 *   (ADR-028/029) and produces the post-interview report; a missing scorer
 *   does not block interviews, it blocks reports, and the strip says so.
 *
 * Green means validated, amber needs attention, red is failure only.
 * Server components — links only, no client JS.
 */

const CAPABILITY_NODES = [
  {
    capability: "asr",
    label: "Speech recognition (ASR)",
    hint: "Transcribes your spoken answers",
    Icon: Mic,
  },
  {
    capability: "llm",
    label: "Interviewer (LLM)",
    hint: "Conducts the interview",
    Icon: Brain,
  },
  {
    capability: "tts",
    label: "Speech output (TTS)",
    hint: "Speaks the interviewer's questions",
    Icon: AudioLines,
  },
  {
    capability: "scorer",
    label: "Evaluation scorer",
    hint: "Scores the completed interview",
    Icon: ClipboardCheck,
  },
] as const;

type CapabilityKey = (typeof CAPABILITY_NODES)[number]["capability"];

const PRIMARY_PILL =
  "inline-flex h-11 cursor-pointer items-center rounded-full bg-emerald-400 px-6 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400";

function servingRow(
  configurations: ProviderConfigSummary[],
  capability: CapabilityKey | "realtime",
): ProviderConfigSummary | null {
  return (
    configurations.find((row) => row.isEnabled && row.capabilities[capability]) ??
    null
  );
}

/**
 * Node state in the capability strip: the serving provider's name once
 * validated, amber while unvalidated, red after a failed check, dim when
 * nothing is configured for that capability.
 */
function nodeState(row: ProviderConfigSummary | null) {
  if (!row) {
    return {
      dot: "bg-ink-muted/60",
      word: "Not configured",
      tone: "text-ink-muted",
    };
  }
  switch (row.credentialStatus) {
    case "valid":
      return {
        dot: "bg-emerald-400",
        word: row.providerName,
        tone: "text-emerald-400",
      };
    case "unvalidated":
      return {
        dot: "bg-amber-400",
        word: `${row.providerName}, not validated yet`,
        tone: "text-amber-300",
      };
    default:
      return {
        dot: "bg-red-400",
        word: `${row.providerName}, check failed`,
        tone: "text-red-400",
      };
  }
}

const UNKNOWN_STATE = {
  dot: "bg-ink-muted/60",
  word: "Unknown",
  tone: "text-ink-muted",
} as const;

interface CapabilityStripProps {
  configurations: ProviderConfigSummary[];
  readinessFailed: boolean;
  /** Selected runtime from ADR-006 — realtime OR custom, not both. */
  runtimeReady?: boolean;
  runtimeMode?: "realtime" | "custom" | "none";
  runtimeProvider?: string | null;
  /** Custom capabilities still missing or unvalidated, from selectRuntime. */
  runtimeRequiredCapabilities?: CustomCapability[];
}

/** All three custom capabilities configured AND proven by their probe. */
function customInterviewReady(configurations: ProviderConfigSummary[]): boolean {
  return CUSTOM_REQUIRED_CAPABILITIES.every((capability) => {
    const row = servingRow(configurations, capability);
    return row !== null && row.credentialStatus === "valid";
  });
}

export function ConsoleBanner({
  configurations,
  readinessFailed,
  runtimeReady,
  runtimeMode,
  runtimeProvider,
  runtimeRequiredCapabilities = [],
}: CapabilityStripProps) {
  const interviewerReady =
    runtimeReady ??
    (!readinessFailed &&
      (runtimeMode === "realtime"
        ? servingRow(configurations, "realtime") !== null
        : customInterviewReady(configurations)));
  const customBlocked = !interviewerReady && !readinessFailed && runtimeMode !== "realtime";
  const missing = runtimeRequiredCapabilities.map((capability) => capability.toUpperCase());

  return (
    <section className="rounded-3xl border border-line bg-raised p-8 sm:p-10 lg:p-12">
      <div className="flex flex-col gap-8 lg:grid lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-center">
        <div>
          <h2 className="font-display text-3xl font-semibold tracking-tight text-ink sm:text-4xl">
            Ready for a round?
          </h2>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-ink-muted sm:text-base">
            {readinessFailed
              ? "Capability status could not be loaded. Check back shortly."
              : interviewerReady
                ? runtimeMode === "realtime"
                  ? `Your realtime agent${runtimeProvider ? ` (${runtimeProvider})` : ""} is set up. Launch an interview and step into the room.`
                  : `All three interview capabilities${runtimeProvider ? ` (interviewer: ${runtimeProvider})` : ""} are set up. Launch an interview and step into the room.`
                : customBlocked
                  ? `Configure and validate all three capabilities — speech recognition (ASR), interviewer (LLM) and speech output (TTS) — before starting a session.${missing.length ? ` Still needed: ${missing.join(", ")}.` : ""}`
                  : "Configure a pre-configured realtime agent before starting a session."}
          </p>
          <div className="mt-8 flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            {interviewerReady ? (
              <>
                <Link href="/dashboard/interview/generate" className={PRIMARY_PILL}>
                  Interview generation
                </Link>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled
                  aria-disabled
                  className="inline-flex h-11 cursor-not-allowed items-center rounded-full bg-surface px-6 text-sm font-semibold text-ink-muted"
                >
                  Interview generation
                </button>
                {!readinessFailed ? (
                  <Link
                    href="/dashboard/configuration"
                    className="text-sm font-medium text-emerald-400 underline decoration-emerald-400/40 underline-offset-4 outline-none transition-colors hover:text-emerald-300 focus-visible:ring-2 focus-visible:ring-emerald-400"
                  >
                    {customBlocked
                      ? "Set up all three AI capabilities"
                      : "Set up the realtime agent"}
                  </Link>
                ) : null}
              </>
            )}
          </div>
        </div>
        <Image
          src={illustration}
          alt=""
          aria-hidden
          className="hidden h-44 object-contain lg:block"
        />
      </div>
    </section>
  );
}

export function CapabilityStrip({
  configurations,
  readinessFailed,
}: CapabilityStripProps) {
  const interviewReady = !readinessFailed && customInterviewReady(configurations);
  const scorerConfigured =
    !readinessFailed && servingRow(configurations, "scorer") !== null;

  return (
    <section
      aria-label="AI capability status"
      className="rounded-2xl border border-line bg-surface p-4 sm:p-5"
    >
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4 xl:gap-3">
        {CAPABILITY_NODES.map((node) => {
          const row = servingRow(configurations, node.capability);
          const state = readinessFailed ? UNKNOWN_STATE : nodeState(row);
          return (
            <li key={node.capability}>
              <Link
                href="/dashboard/configuration"
                className="flex flex-col gap-1.5 rounded-xl px-1.5 py-1.5 outline-none transition-colors hover:bg-raised focus-visible:ring-2 focus-visible:ring-emerald-400"
              >
                <span className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line bg-raised text-ink-soft">
                    <node.Icon className="h-4 w-4" aria-hidden />
                    <span
                      className={`absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface ${state.dot}`}
                    />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col leading-tight">
                    <span className="text-sm font-medium text-ink">
                      {node.label}
                    </span>
                    <span className="mt-0.5 truncate text-xs text-ink-muted">
                      {node.hint}
                    </span>
                  </span>
                </span>
                <span
                  className={`flex shrink-0 items-center gap-1.5 pl-12 text-xs font-medium ${state.tone}`}
                >
                  <span
                    aria-hidden
                    className={`h-1.5 w-1.5 rounded-full ${state.dot}`}
                  />
                  <span className="min-w-0 max-w-full truncate">
                    {state.word}
                  </span>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {!readinessFailed && !interviewReady ? (
        <p className="mt-2 px-1.5 text-xs text-ink-muted">
          Custom interviews need all three capabilities — speech recognition
          (ASR), interviewer (LLM) and speech output (TTS) — configured and
          validated in AI configuration.
        </p>
      ) : null}
      {!readinessFailed && !scorerConfigured ? (
        <p className="mt-2 px-1.5 text-xs text-ink-muted">
          Reports need the separately configured evaluation scorer — set it up
          in AI configuration.
        </p>
      ) : null}
    </section>
  );
}
