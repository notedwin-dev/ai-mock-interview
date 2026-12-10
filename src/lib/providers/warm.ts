import { generateJson } from "@/lib/ai/llm";
import { synthesizeSpeech } from "@/lib/ai/tts";
import {
  resolveForOutboundCall,
  type RuntimeMode,
} from "@/lib/providers/config";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import type { Capability } from "@/lib/providers/registry";
import { withDeadline } from "@/lib/utils/deadline";
import { z } from "zod";

/**
 * Pre-join provider warm-up (waiting room).
 *
 * Resolves the routes the session pipeline will need, and for composed custom
 * sessions exercises the TTS and LLM wires once with the smallest possible
 * payload, so provider resolution, the sealed shared route cache, TLS and the
 * first tokens are already warm when the candidate joins.
 *
 * Fail-open by construction: every step is independently bounded and its
 * failure is recorded, never thrown. This module performs NO writes: it never
 * probes or changes credential status, never enables/disables a row, never
 * creates an interview session and never touches transcript data. Realtime
 * sessions only resolve their route; the LiveKit/client token minting stays in
 * `webrtc/token`, which owns snapshot validation.
 */

/** Deadlines are per step so one stalled provider cannot consume another's budget. */
export const WARM_RESOLVE_TIMEOUT_MS = 3_000;
export const WARM_TTS_TIMEOUT_MS = 6_000;
export const WARM_LLM_TIMEOUT_MS = 2_000;

/** The synthesis probe is deliberately tiny: one syllable through the real wire. */
export const WARM_TTS_TEXT = "ok";
/** One-word prompt; the answer is ignored, only the round trip matters. */
export const WARM_LLM_PROMPT = 'Reply with JSON: {"ok":true}';

const WARM_LLM_SCHEMA = z.object({ ok: z.boolean() });

export interface WarmDeps {
  resolve: (capability: Capability) => Promise<ProviderRoute>;
  /** Real default: `synthesizeSpeech(route, text)`. */
  tts: (route: ProviderRoute, text: string) => Promise<unknown>;
  /** Real default: a one-word `generateJson(route, ...)` call. */
  llm: (route: ProviderRoute, prompt: string) => Promise<unknown>;
}

export interface WarmOptions {
  userId: string;
  runtimeMode: RuntimeMode | string | null | undefined;
  deps?: Partial<WarmDeps>;
}

export interface WarmResult {
  /** True only when every attempted step succeeded. */
  ok: boolean;
  warmed: string[];
  failed: string[];
  elapsedMs: number;
}

/** Canonical report order so parallel steps still produce a stable body. */
const STEP_ORDER = [
  "resolve:asr",
  "resolve:llm",
  "resolve:realtime",
  "resolve:tts",
  "tts:synthesize",
  "llm:generate",
] as const;

type StepName = (typeof STEP_ORDER)[number];

type StepOutcome<T> =
  | { ok: true; value: T }
  | { ok: false };

function defaultDeps(userId: string, mode: RuntimeMode): WarmDeps {
  return {
    resolve: (capability) => resolveForOutboundCall(userId, capability, { mode }),
    tts: (route, text) => synthesizeSpeech(route, text),
    llm: (route, prompt) =>
      generateJson(route, {
        schema: WARM_LLM_SCHEMA,
        instructions: "Return a tiny JSON acknowledgement.",
        prompt,
      }),
  };
}

/**
 * Race one step against its own deadline. The provider adapters apply their
 * own (longer) internal timeouts; this outer bound is what keeps the waiting
 * room responsive when a provider stalls before those fire.
 */
function bounded<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
  return withDeadline(Promise.resolve().then(run), AbortSignal.timeout(timeoutMs));
}

export async function warmInterviewProviders(options: WarmOptions): Promise<WarmResult> {
  const startedAt = Date.now();
  const mode = options.runtimeMode;
  if (mode !== "custom" && mode !== "realtime") {
    // Legacy/unknown session values must not break the waiting room.
    return { ok: true, warmed: [], failed: [], elapsedMs: 0 };
  }

  const defaults = defaultDeps(options.userId, mode);
  const deps: WarmDeps = {
    resolve: options.deps?.resolve ?? defaults.resolve,
    tts: options.deps?.tts ?? defaults.tts,
    llm: options.deps?.llm ?? defaults.llm,
  };
  const outcomes = new Map<StepName, boolean>();

  const attempt = async <T>(
    step: StepName,
    timeoutMs: number,
    run: () => Promise<T>,
  ): Promise<StepOutcome<T>> => {
    try {
      const value = await bounded(run, timeoutMs);
      outcomes.set(step, true);
      return { ok: true, value };
    } catch {
      outcomes.set(step, false);
      return { ok: false };
    }
  };

  if (mode === "custom") {
    const [, llm, tts] = await Promise.all([
      attempt("resolve:asr", WARM_RESOLVE_TIMEOUT_MS, () => deps.resolve("asr")),
      attempt("resolve:llm", WARM_RESOLVE_TIMEOUT_MS, () => deps.resolve("llm")),
      attempt("resolve:tts", WARM_RESOLVE_TIMEOUT_MS, () => deps.resolve("tts")),
    ]);

    // A capability that did not resolve cannot be exercised; its resolution
    // failure is already recorded and must not be retried (no retries).
    await Promise.all([
      tts.ok
        ? attempt("tts:synthesize", WARM_TTS_TIMEOUT_MS, async () => {
            await deps.tts(tts.value, WARM_TTS_TEXT);
          })
        : null,
      llm.ok
        ? attempt("llm:generate", WARM_LLM_TIMEOUT_MS, async () => {
            await deps.llm(llm.value, WARM_LLM_PROMPT);
          })
        : null,
    ]);
  } else {
    const [realtime, tts] = await Promise.all([
      attempt("resolve:realtime", WARM_RESOLVE_TIMEOUT_MS, () => deps.resolve("realtime")),
      // Optional capability: realtime rows need not carry TTS, so a rejection
      // here is expected and is NOT a failure of the warm-up.
      (async (): Promise<StepOutcome<ProviderRoute>> => {
        try {
          const route = await bounded(() => deps.resolve("tts"), WARM_RESOLVE_TIMEOUT_MS);
          return { ok: true, value: route };
        } catch {
          return { ok: false };
        }
      })(),
    ]);
    if (realtime.ok) outcomes.set("resolve:realtime", true);
    else outcomes.set("resolve:realtime", false);
    if (tts.ok) outcomes.set("resolve:tts", true);
  }

  const warmed: string[] = [];
  const failed: string[] = [];
  for (const step of STEP_ORDER) {
    const outcome = outcomes.get(step);
    if (outcome === true) warmed.push(step);
    else if (outcome === false) failed.push(step);
  }
  return {
    ok: failed.length === 0,
    warmed,
    failed,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  };
}
