// Type-only: this module is imported by a client component, so pulling in the
// config service (Prisma / node:module) would break the browser bundle.
import type { ProviderConfigSummary, RuntimeMode } from "@/lib/providers/config";
import { isRealtimeRoomProvider } from "@/lib/providers/realtime-models";
import type { InterviewSetupInput } from "./validation";

/**
 * Runtime selection (ADR-006): an interview uses exactly ONE runtime —
 * Option A (native realtime agent) OR Option B (composed custom pipeline).
 * A realtime row on its own is sufficient; the custom path requires ASR, LLM
 * AND TTS, each with a serving row and a VALID credential — nothing is
 * optional in custom mode. The scorer never gates an interview (it gates
 * reports).
 */
export type InterviewRuntimeMode = "realtime" | "custom" | "none";

/** The three custom capabilities that must all be ready before launch. */
export type CustomCapability = "asr" | "llm" | "tts";
type RuntimeCapability = "realtime" | CustomCapability;

export const CUSTOM_REQUIRED_CAPABILITIES: readonly CustomCapability[] = [
  "asr",
  "llm",
  "tts",
];

/** Pure, server-free filter: a realtime row carries the realtime capability. */
function rowsForRuntime(
  rows: ProviderConfigSummary[],
  mode: RuntimeMode | null,
): ProviderConfigSummary[] {
  if (!mode) return rows;
  return rows.filter((row) => {
    const isRealtime = Boolean(row.capabilities.realtime);
    if (mode === "realtime") return isRealtime;
    // The data model allows one row to serve several capabilities. Dropping
    // every realtime-capable row in custom mode would hide the LLM route of a
    // mixed row, so retain it for its non-realtime capabilities.
    return !isRealtime || Object.keys(row.capabilities).some((key) => key !== "realtime");
  });
}

export interface RuntimeSelection {
  mode: InterviewRuntimeMode;
  ready: boolean;
  servingProvider: string | null;
  /** Custom capabilities without a serving row or a VALID credential. */
  requiredCapabilities: CustomCapability[];
  row: ProviderConfigSummary | null;
}

function bestServingRow(
  rows: ProviderConfigSummary[],
  capability: RuntimeCapability,
): ProviderConfigSummary | null {
  return (
    rows
      .filter((row) => row.isEnabled && row.capabilities[capability])
      .sort((a, b) => {
        // A validated connection must not be shadowed by an older dummy row.
        if (a.credentialStatus === "valid" && b.credentialStatus !== "valid") return -1;
        if (b.credentialStatus === "valid" && a.credentialStatus !== "valid") return 1;
        return 0;
      })[0] ?? null
  );
}

/**
 * In the realtime path the native agent gathers purpose/role/JD and asks
 * follow-ups live in the room, so launch needs no pre-chat LLM and no ASR/TTS
 * rows. Only the evaluation mode is chosen up front.
 */
export function buildRealtimeLaunchInput(
  categoryId: string,
  strictness: "supportive" | "balanced" | "rigorous",
  idempotencyKey?: string,
): InterviewSetupInput & { idempotencyKey?: string } {
  return {
    jobRole: "General practice",
    jobDescription: undefined,
    categoryId,
    evaluationMode: strictness,
    runtimeMode: "preset_realtime",
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

/**
 * The planner/room UI must follow the runtime `selectRuntime` actually
 * resolved, not the account's legacy `activeRuntimeMode` column. A legacy
 * account can have `activeRuntimeMode = null` while its validated custom rows
 * resolve to custom; keying the UI off the raw column would render the
 * realtime planner and ignore those rows. `none` only reaches a caller that
 * ignored `ready`, where realtime is the safest non-custom fallback.
 */
export function plannerRuntimeMode(mode: InterviewRuntimeMode): RuntimeMode {
  return mode === "custom" ? "custom" : "realtime";
}

export function selectRuntime(
  rows: ProviderConfigSummary[],
  activeMode: RuntimeMode | null = null,
): RuntimeSelection {
  // Only the selected runtime is considered. Rows saved under the other
  // runtime stay in the database but are inactive for this interview.
  const scoped = rowsForRuntime(rows, activeMode);
  // A mixed row stays available for its custom capabilities, but must not be
  // selected as a realtime route for an account that saved a non-realtime mode.
  // Only an explicit realtime choice (or a legacy unset mode) can launch one.
  const realtime =
    activeMode === null || activeMode === "realtime"
      ? bestServingRow(
          scoped.filter((row) => isRealtimeRoomProvider(row.providerName, row.baseUrl)),
          "realtime",
        )
      : null;
  if (realtime) {
    return {
      mode: "realtime",
      // A realtime interview only launches on a credential that has actually
      // passed its capability probe.
      ready: realtime.credentialStatus === "valid",
      servingProvider: realtime.providerName,
      requiredCapabilities: [],
      row: realtime,
    };
  }

  // Custom mode: every interview capability needs a serving row AND a
  // credential that has actually passed its capability probe. A missing or
  // merely unvalidated ASR/TTS row is as blocking as a missing LLM row.
  const serving = CUSTOM_REQUIRED_CAPABILITIES.map((capability) => ({
    capability,
    row: bestServingRow(scoped, capability),
  }));
  const llm = serving.find((entry) => entry.capability === "llm")?.row ?? null;
  const hasCustomRows = scoped.some(
    (row) => row.capabilities.llm || row.capabilities.asr || row.capabilities.tts,
  );
  const requiredCapabilities = serving
    .filter((entry) => !entry.row || entry.row.credentialStatus !== "valid")
    .map((entry) => entry.capability);
  return {
    mode: llm || hasCustomRows ? "custom" : "none",
    ready: requiredCapabilities.length === 0,
    servingProvider: llm?.providerName ?? null,
    requiredCapabilities,
    row: llm,
  };
}
