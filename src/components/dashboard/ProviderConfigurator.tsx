"use client";

import { useMemo, useRef, useState } from "react";
import {
  AudioLines,
  Brain,
  Check,
  ClipboardCheck,
  Loader2,
  Mic,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { Capability, ModelSuggestion } from "@/lib/providers/registry";
import {
  isRealtimeRoomProvider,
  REALTIME_PROVIDERS,
  realtimeModelFor,
} from "@/lib/providers/realtime-models";
import { PRESET_ADAPTERS, PRESET_MODEL_SUGGESTIONS } from "@/lib/providers/registry";
import type { ProviderConfigSummary, RuntimeMode } from "@/lib/providers/config";
import { scopeModelsToCapability } from "@/lib/providers/model-capability";
import { VOICE_LANGUAGES, type VoiceLanguage } from "@/lib/providers/voice-catalog";
import type {
  CapabilityProbeResult,
  ConfigurationProbeResult,
  DiscoveryResult,
} from "@/lib/providers/probe";
import type { VoiceListResult } from "@/lib/providers/voice-catalog";

/**
 * AI configuration experience. The page supports two mutually exclusive
 * interview runtime options:
 *
 *  - Pre-configured Realtime Agents: Gemini Live / OpenAI Realtime run the
 *    whole interview as one native realtime session; users don't configure
 *    separate speech-recognition, interviewer and speech-output models in
 *    this mode. One row per provider: when a row for the provider already
 *    exists, adding realtime PATCHes the capability onto it.
 *  - Custom Configuration: speech recognition, interviewer, speech output
 *    and the evaluation scorer, each with pre-configured provider chips and
 *    its own Custom OpenAI-compatible option (own Base URL, API key and exact
 *    model_id). Nothing is inherited or substituted across capabilities; the
 *    scorer is configured independently of the interviewer model.
 *
 * Which option runs an interview is chosen at interview creation, not here.
 *
 * Model setup is list-driven: every form waits for the API key, then loads
 * the provider's model list and the user picks an exact ID — no manual typing
 * by default. Pre-create forms use transient discovery
 * (POST /api/v1/providers/discover-models, key used once, never stored);
 * stored rows use the per-row endpoint with the stored key. When a provider
 * exposes no list endpoint, the approved catalogue offers the choices; only a
 * custom endpoint with neither falls back to manual entry.
 *
 * Credentials are write-only (sent to the API, never displayed or stored in
 * client state beyond a password field), model IDs are always the exact
 * provider strings, and a failed test is reported honestly.
 */

const CAPABILITY_SECTIONS = [
  {
    capability: "asr",
    title: "Speech recognition",
    role: "Speech recognition provider and model.",
    Icon: Mic,
  },
  {
    capability: "llm",
    title: "AI interviewer",
    role: "Interview conversation, question generation and follow-ups.",
    Icon: Brain,
  },
  {
    capability: "tts",
    title: "Voice output",
    role: "Interviewer speech synthesis provider and model.",
    Icon: AudioLines,
  },
  {
    capability: "scorer",
    title: "Feedback scorer",
    role: "Scores completed interviews separately from the interviewer model.",
    Icon: ClipboardCheck,
  },
] as const satisfies ReadonlyArray<{
  capability: Capability;
  title: string;
  role: string;
  Icon: LucideIcon;
}>;

const CAPABILITY_LABELS: Record<Capability, string> = {
  asr: "Speech recognition",
  llm: "AI interviewer",
  tts: "Voice output",
  scorer: "Feedback scorer",
  realtime: "Realtime",
};

const CREDENTIAL_STATUS: Record<
  string,
  { word: string; dot: string; text: string; hint: string }
> = {
  valid: {
    word: "Validated",
    dot: "bg-emerald-400",
    text: "text-emerald-400",
    hint: "A capability test passed for this configuration.",
  },
  unvalidated: {
    word: "Not validated yet",
    dot: "bg-amber-400",
    text: "text-amber-300",
    hint: "Run a capability test to prove this configuration works.",
  },
  invalid: {
    word: "Check failed",
    dot: "bg-red-400",
    text: "text-red-400",
    hint: "Fix the failing test result, then re-test before enabling.",
  },
};

const FIELD_CLASS =
  "h-11 w-full rounded-full border border-transparent bg-raised px-5 text-sm text-ink outline-none transition-colors placeholder:text-ink-muted focus:border-emerald-400/70 focus:ring-2 focus:ring-emerald-400/20";
const LABEL_CLASS = "text-xs font-medium uppercase tracking-wide text-ink-muted";
const PRIMARY_PILL =
  "inline-flex h-10 cursor-pointer items-center gap-2 rounded-full bg-emerald-400 px-5 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-emerald-400";
const GHOST_PILL =
  "inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-line bg-transparent px-4 text-sm font-medium text-ink-soft outline-none transition-colors hover:border-ink-muted hover:text-ink focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-50";
const DANGER_PILL =
  "inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-red-400/40 bg-transparent px-4 text-sm font-medium text-red-300 outline-none transition-colors hover:border-red-400 hover:text-red-200 focus-visible:ring-2 focus-visible:ring-red-400/50 disabled:cursor-not-allowed disabled:opacity-50";

type ApiError = { code: string; message: string };

async function callApi<T>(
  input: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  try {
    const response = await fetch(input, init);
    const text = await response.text();
    const body = text ? (JSON.parse(text) as unknown) : null;
    if (!response.ok) {
      const error = (body as { error?: ApiError } | null)?.error;
      return {
        ok: false,
        error: error ?? { code: "internal_error", message: "Something went wrong. Try again." },
      };
    }
    return { ok: true, data: body as T };
  } catch {
    return {
      ok: false,
      error: { code: "network_error", message: "The request could not reach the server." },
    };
  }
}

/**
 * Raw per-row discovery outcome (stored-key discovery). Forms resolve it
 * into picker state together with the capability's catalogue fallback.
 */
interface RowModelList {
  state: "loading" | "done";
  result: DiscoveryResult | null;
}

/**
 * Picker state resolved from a discovery outcome: model setup waits for the
 * API key, then lists the provider's models and the user picks. Typing an ID
 * is the last resort, never the default. Priority: live discovery, approved
 * catalogue fallback, then manual entry when neither exists.
 */
interface ModelListState {
  state: "idle" | "loading" | "ready" | "failed";
  models: string[];
  /** Where the picker options came from, when ready. */
  source: "discovery" | "catalogue" | null;
  note?: string;
}

const IDLE_MODEL_LIST: ModelListState = { state: "idle", models: [], source: null };

/**
 * Voice picker state. Loaded only for the speech-output capability, after a
 * model is chosen; the empty value always means "Provider default" and is
 * omitted from the saved capability settings.
 */
interface VoiceListState {
  state: "idle" | "loading" | "ready" | "failed";
  voices: Array<{ id: string; label: string }>;
  source: "provider" | "catalogue" | null;
  note?: string;
}

const IDLE_VOICE_LIST: VoiceListState = { state: "idle", voices: [], source: null };

function resolveModelList(
  raw: RowModelList,
  catalogue: readonly ModelSuggestion[],
  capability: Capability,
  providerType: "preset" | "custom",
): ModelListState {
  if (raw.state === "loading") return { state: "loading", models: [], source: null };
  const result = raw.result;
  if (result === null) return IDLE_MODEL_LIST;
  const catalogueIds = catalogue.map((s) => s.modelId);
  if (result.ok) {
    if (result.models && result.models.length > 0) {
      // A model-list endpoint returns every model the key can see, so scope
      // it to this capability's curated catalogue before offering it in the
      // picker.
      const scoped = scopeModelsToCapability(
        result.models,
        catalogue,
        capability,
        providerType,
      );
      if (scoped.models.length === 0) {
        return { state: "failed", models: [], source: null, note: scoped.note };
      }
      return {
        state: "ready",
        models: scoped.models,
        source: scoped.source,
        note: scoped.note,
      };
    }
    if (catalogueIds.length > 0) {
      return {
        state: "ready",
        models: catalogueIds,
        source: "catalogue",
        note: "This provider exposes no model list — the choices below come from the approved model catalogue; verify the exact ID in your provider console.",
      };
    }
    return {
      state: "failed",
      models: [],
      source: null,
      note: "This provider exposes no model list — enter the exact model ID from your provider console.",
    };
  }
  if (catalogueIds.length > 0) {
    return {
      state: "ready",
      models: catalogueIds,
      source: "catalogue",
      note: `${result.detail} Choices below come from the approved model catalogue; verify the exact ID in your provider console.`,
    };
  }
  return { state: "failed", models: [], source: null, note: result.detail };
}

function suggestionsFor(
  capability: Capability,
  providerName: string | null,
): readonly ModelSuggestion[] {
  if (!providerName) return [];
  // Scorer is an LLM-shaped call; reuse the preset's LLM suggestions.
  const source = capability === "scorer" ? "llm" : capability;
  return PRESET_MODEL_SUGGESTIONS[providerName]?.[source] ?? [];
}

function friendlyProviderName(row: ProviderConfigSummary): string {
  if (row.providerType === "preset") {
    return PRESET_ADAPTERS.find((p) => p.providerName === row.providerName)?.displayName ?? row.providerName;
  }
  return row.providerName;
}

/** Pin row-scoped calls to the exact config when a provider serves several capabilities. */
function rowQuery(row: ProviderConfigSummary): string {
  return `?configId=${encodeURIComponent(row.userProviderConfigurationId)}`;
}

const VOICE_LANGUAGE_LABELS: Record<VoiceLanguage, string> = {
  en: "English",
  zh: "Chinese",
  ms: "Malay",
};

/** Matches the server's Fish wire selector so the language picker only shows there. */
function isFishVoiceTarget(providerName: string, baseUrl?: string | null): boolean {
  let host = "";
  try {
    host = new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    /* no usable base URL */
  }
  return providerName === "fish-audio" || host === "fish.audio" || host.endsWith(".fish.audio");
}

interface ProviderConfiguratorProps {
  initialConfigurations: ProviderConfigSummary[];
  initialActiveMode: RuntimeMode | null;
}

export function ProviderConfigurator({
  initialConfigurations,
  initialActiveMode,
}: ProviderConfiguratorProps) {
  const [rows, setRows] = useState<ProviderConfigSummary[]>(initialConfigurations);
  // One identity counter per row so a slow voice list from an earlier model
  // cannot overwrite the options of the model currently selected (PR #14).
  const voiceRequestRef = useRef<Record<string, number>>({});
  // The saved choice wins; legacy accounts with no explicit choice infer it
  // from the rows on first visit. Modes stay switchable — no deletion needed.
  const [mode, setMode] = useState<"realtime" | "custom" | null>(() => {
    if (initialActiveMode) return initialActiveMode;
    if (initialConfigurations.some((row) => row.capabilities.realtime)) return "realtime";
    if (
      initialConfigurations.some(
        (row) => row.capabilities.llm || row.capabilities.asr || row.capabilities.tts,
      )
    ) return "custom";
    return null;
  });
  const [switching, setSwitching] = useState(false);
  const [modelsByRow, setModelsByRow] = useState<Record<string, RowModelList>>({});
  const [voicesByRow, setVoicesByRow] = useState<Record<string, VoiceListState>>({});
  const [probeByRow, setProbeByRow] = useState<Record<string, ConfigurationProbeResult>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [actionError, setActionError] = useState<Record<string, ApiError>>({});
  const [collapsed, setCollapsed] = useState<Record<Capability, boolean>>({
    asr: true,
    llm: false,
    tts: true,
    scorer: true,
    realtime: true,
  });

  async function refresh(): Promise<boolean> {
    const result = await callApi<{ configurations: ProviderConfigSummary[] }>(
      "/api/v1/providers/configurations",
      { cache: "no-store" },
    );
    // Only replace the rows on success: a failed re-sync must not erase a
    // configuration that was just saved and is already shown to the user.
    if (result.ok) setRows(result.data.configurations);
    return result.ok;
  }

  /** Switch the active runtime; saved rows of both modes are kept untouched. */
  async function switchMode(next: RuntimeMode) {
    setSwitching(true);
    // Clear the previous attempt's error at the start so a stale failure is
    // never shown while a new switch is in flight or after one succeeds.
    setActionError((current) => {
      const cleared = { ...current };
      delete cleared["mode:switch"];
      return cleared;
    });
    const result = await callApi<{ mode: RuntimeMode }>("/api/v1/providers/runtime-mode", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: next }),
    });
    setSwitching(false);
    if (result.ok) {
      setMode(next);
      // The resolved-for indicator is mode-dependent; re-read it from the
      // server so the active selector reflects the new runtime immediately.
      await refresh();
    } else {
      // Only a failed current attempt keeps its error.
      setActionError((current) => ({ ...current, "mode:switch": result.error }));
    }
  }

  async function runAction(
    key: string,
    action: () => Promise<ApiError | null>,
  ): Promise<ApiError | null> {
    setPending(key);
    setActionError((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    let error: ApiError | null;
    try {
      error = await action();
    } catch (cause) {
      // Never leave the button stuck on "pending" after an unexpected throw.
      error = {
        code: "internal_error",
        message: cause instanceof Error ? cause.message : "The action failed. Try again.",
      };
    } finally {
      setPending(null);
    }
    if (error) setActionError((current) => ({ ...current, [key]: error }));
    return error;
  }

  function clearRowState(rowId: string) {
    // Invalidate in-flight voice requests for a deleted/replaced row.
    voiceRequestRef.current[rowId] = (voiceRequestRef.current[rowId] ?? 0) + 1;
    setProbeByRow((current) => {
      const next = { ...current };
      delete next[rowId];
      return next;
    });
    setModelsByRow((current) => {
      const next = { ...current };
      delete next[rowId];
      return next;
    });
    setVoicesByRow((current) => {
      const next = { ...current };
      delete next[rowId];
      return next;
    });
  }

  async function findModels(row: ProviderConfigSummary) {
    const rowId = row.userProviderConfigurationId;
    // GET …/models runs the list-models wire with the STORED key and answers
    // with the DiscoveryResult union: ok:true with the model IDs (null when
    // the provider has no list endpoint), or ok:false with the probe error
    // taxonomy. The row card resolves the outcome together with the
    // capability's catalogue fallback — a failed discovery never fabricates
    // a model list.
    setModelsByRow((current) => ({
      ...current,
      [rowId]: { state: "loading", result: null },
    }));
    await runAction(`${rowId}:models`, async () => {
      const response = await callApi<DiscoveryResult>(
        `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}/models${rowQuery(row)}`,
        { cache: "no-store" },
      );
      const result: DiscoveryResult = response.ok
        ? response.data
        : { ok: false, errorCode: "provider_error", detail: response.error.message };
      setModelsByRow((current) => ({
        ...current,
        [rowId]: { state: "done", result },
      }));
      return null;
    });
  }

  /** TTS-only voice listing with the stored key; the key never reaches the UI. */
  async function loadVoices(
    row: ProviderConfigSummary,
    modelId?: string,
    language: VoiceLanguage = "en",
  ): Promise<VoiceListState> {
    const rowId = row.userProviderConfigurationId;
    // Every new request for this row supersedes the previous one; only the
    // latest may write picker state (PR #14).
    const requestId = (voiceRequestRef.current[rowId] ?? 0) + 1;
    voiceRequestRef.current[rowId] = requestId;
    const suffix = `${modelId ? `&modelId=${encodeURIComponent(modelId)}` : ""}&language=${encodeURIComponent(language)}`;
    setVoicesByRow((current) => ({ ...current, [rowId]: { state: "loading", voices: [], source: null } }));
    const response = await callApi<VoiceListResult>(
      `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}/voices${rowQuery(row)}${suffix}`,
      { cache: "no-store" },
    );
    const resolved: VoiceListState = response.ok
      ? {
          state: "ready",
          voices: response.data.voices,
          source: response.data.source,
          ...(response.data.note ? { note: response.data.note } : {}),
        }
      : { state: "failed", voices: [], source: null, note: response.error.message };
    if (voiceRequestRef.current[rowId] !== requestId) return resolved;
    setVoicesByRow((current) => ({ ...current, [rowId]: resolved }));
    return resolved;
  }

  async function runProbe(row: ProviderConfigSummary) {
    const key = `${row.userProviderConfigurationId}:probe`;
    await runAction(key, async () => {
      const result = await callApi<ConfigurationProbeResult>(
        `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}/probe${rowQuery(row)}`,
        { method: "POST" },
      );
      if (!result.ok) return result.error;
      setProbeByRow((current) => ({
        ...current,
        [row.userProviderConfigurationId]: result.data,
      }));
      // The probe writes the stored credential status (and disables the row
      // on failure server-side) — re-sync the summary list.
      await refresh();
      return null;
    });
  }

  async function patchRow(
    row: ProviderConfigSummary,
    patch: Record<string, unknown>,
    key: string,
  ): Promise<boolean> {
    const savedResult: { configuration: ProviderConfigSummary | null } = { configuration: null };
    const error = await runAction(key, async () => {
      const result = await callApi<{ configuration: ProviderConfigSummary }>(
        `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}${rowQuery(row)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          // The server conditions the write on this version and returns a
          // conflict if another tab changed the row first.
          body: JSON.stringify({ ...patch, configurationVersion: row.configurationVersion }),
        },
      );
      if (!result.ok) return result.error;
      savedResult.configuration = result.data.configuration;
      return null;
    });
    if (error === null) {
      // Reflect the confirmed PATCH immediately; a later re-read only refines
      // resolvedFor annotations and must not erase this successful write.
      const saved = savedResult.configuration;
      if (saved) {
        setRows((current) =>
          current.map((candidate) =>
            candidate.userProviderConfigurationId === saved.userProviderConfigurationId
              ? saved
              : candidate,
          ),
        );
      }
      // A PATCH can change which row the server resolves for a capability.
      // Keep the control pending through the re-read so the candidate cannot
      // submit another edit against a stale resolvedFor annotation.
      setPending(key);
      try {
        await refresh();
      } finally {
        setPending(null);
      }
    }
    if (error?.code === "config_conflict") {
      // Another tab won the write: re-read so the candidate can retry against
      // the current version instead of resubmitting stale data.
      await refresh();
    }
    if (!error && typeof patch.apiKey === "string") {
      // The cached probe was produced with the old credential. Discard it
      // only after the key save succeeds; a failed PATCH keeps the old result.
      setProbeByRow((current) => {
        const next = { ...current };
        delete next[row.userProviderConfigurationId];
        return next;
      });
    }
    return error === null;
  }

  async function deleteRow(row: ProviderConfigSummary) {
    // Confirmation is the in-row two-step control; no extra browser dialog.
    const key = `${row.userProviderConfigurationId}:delete`;
    const error = await runAction(key, async () => {
      const response = await fetch(
        `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}${rowQuery(row)}`,
        { method: "DELETE" },
      );
      if (!response.ok && response.status !== 204) {
        const body = (await response.json().catch(() => null)) as { error?: ApiError } | null;
        return body?.error ?? { code: "internal_error", message: "Delete failed." };
      }
      setRows((current) =>
        current.filter(
          (candidate) =>
            candidate.userProviderConfigurationId !== row.userProviderConfigurationId,
        ),
      );
      clearRowState(row.userProviderConfigurationId);
      return null;
    });
    if (error === null) await refresh();
  }

  /** Pick which saved configuration is active for each capability. */
  async function setActive(row: ProviderConfigSummary, capability: Capability) {
    // A new attempt supersedes every failed activation for this capability,
    // including ones keyed to a previously selected provider; errors for
    // other capabilities stay visible.
    setActionError((current) => {
      const next: Record<string, ApiError> = {};
      const suffix = `:active:${capability}`;
      for (const [key, error] of Object.entries(current)) {
        if (!key.endsWith(suffix)) next[key] = error;
      }
      return next;
    });
    const key = `${row.userProviderConfigurationId}:active:${capability}`;
    const error = await runAction(key, async () => {
      const response = await fetch(
        `/api/v1/providers/configurations/${encodeURIComponent(row.providerName)}/active`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ capability }),
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: ApiError } | null;
        return body?.error ?? { code: "internal_error", message: "Could not change active configuration." };
      }
      return null;
    });
    if (error === null && !(await refresh())) {
      // The activation succeeded but the follow-up read failed. Surface that
      // explicitly instead of leaving the candidate with a silently stale view.
      setActionError((current) => ({
        ...current,
        [key]: {
          code: "internal_error",
          message: "Active configuration saved, but the list could not be refreshed. Reload to see it.",
        },
      }));
    }
  }

  /**
   * Realtime rows are created on their own, one per provider, carrying only
   * the realtime capability. The same provider's LLM/ASR/TTS rows are never
   * patched here — each capability keeps its own credential and test result.
   * Realtime models are admin-fixed: only a credential is requested.
   */
  async function addRealtime(
    providerName: string,
    apiKey: string | null,
  ): Promise<boolean> {
    const modelId = realtimeModelFor(providerName);
    if (!modelId) {
      setActionError((current) => ({
        ...current,
        [`realtime:${providerName}`]: {
          code: "invalid_input",
          message: "This realtime provider is not available.",
        },
      }));
      return false;
    }
    const key = `realtime:${providerName}`;
    const error = await runAction(key, async () => {
      const result = await callApi<{ configuration: ProviderConfigSummary }>(
        "/api/v1/providers/configurations",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            providerType: "preset",
            providerName,
            apiKey: apiKey ?? "",
            capabilities: { realtime: { modelId } },
          }),
        },
      );
      if (!result.ok) return result.error;
      // Show the configuration returned by the POST immediately; refresh()
      // only overwrites rows when it succeeds, so a failed re-sync cannot
      // make a completed setup look like it was never saved.
      const saved = result.data.configuration;
      setRows((current) => [
        saved,
        ...current.filter((row) => row.userProviderConfigurationId !== saved.userProviderConfigurationId),
      ]);
      await refresh();
      return null;
    });
    return error === null;
  }

  // Count only rows that cannot serve the selected view. A mixed row still
  // supplies its custom cards (LLM/ASR/TTS); a scorer-only row is usable for
  // reports in either mode, so it is never "inactive".
  const inactiveCount = rows.filter((row) =>
    mode === "realtime"
      ? !row.capabilities.realtime && !row.capabilities.scorer
      : !(row.capabilities.llm || row.capabilities.asr || row.capabilities.tts || row.capabilities.scorer),
  ).length;

  if (mode === null) {
    return (
      <ModeSelector
        onSelect={(selected) => void switchMode(selected)}
        configured={rows.length > 0}
        switching={switching}
        error={actionError["mode:switch"]}
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <span className="text-sm text-ink-muted">
          Runtime:{" "}
          <strong className="text-ink">
            {mode === "realtime" ? "Pre-configured Mode (Fixed Providers)" : "Advanced Mode (Custom Providers)"}
          </strong>
        </span>
        <button
          type="button"
          onClick={() => setMode(null)}
          className={GHOST_PILL}
        >
          Change mode
        </button>
      </div>
      {inactiveCount > 0 ? (
        <p className="text-xs text-ink-muted" role="status">
          {inactiveCount} saved configuration{inactiveCount === 1 ? "" : "s"} from the other
          mode {inactiveCount === 1 ? "is" : "are"} kept and inactive — switch modes to use{" "}
          {inactiveCount === 1 ? "it" : "them"} again.
        </p>
      ) : null}
      {actionError["mode:switch"] ? (
        <p className="text-xs text-red-400" role="alert">
          {actionError["mode:switch"]!.message}
        </p>
      ) : null}

      {mode === "realtime" ? (
        <PreconfiguredModePanel
          rows={rows}
          pending={pending}
          actionError={actionError}
          probeByRow={probeByRow}
          onProbe={runProbe}
          onPatch={patchRow}
          onDelete={deleteRow}
          onAddRealtime={addRealtime}
        />
      ) : (
        <section
          aria-labelledby="custom-config-heading"
          className="overflow-hidden rounded-3xl border border-line bg-surface"
        >
          <OptionCardHeader
            id="custom-config-heading"
            title="Advanced Mode"
            badge="Custom providers"
            subtitle="Pick a provider tag per capability, or Custom to supply your own endpoint. Each capability stays independent."
          />
          <div className="border-t border-line">
            {CAPABILITY_SECTIONS.map((section) => (
              <CapabilitySection
                key={section.capability}
                section={section}
                rows={rows}
                collapsed={collapsed[section.capability]}
                onToggle={() =>
                  setCollapsed((c) => ({ ...c, [section.capability]: !c[section.capability] }))
                }
                modelsByRow={modelsByRow}
                voicesByRow={voicesByRow}
                onLoadVoices={loadVoices}
                probeByRow={probeByRow}
                pending={pending}
                actionError={actionError}
                onFindModels={findModels}
                onProbe={runProbe}
                onPatch={patchRow}
                onDelete={deleteRow}
                onSetActive={setActive}
                onCreated={async () => {
                  await refresh();
                }}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/* ---------------------------------- readiness ---------------------------------- */

function readinessFor(rows: ProviderConfigSummary[], capability: Capability) {
  const serving = rows.filter((row) => row.capabilities[capability]);
  const enabled = serving.find((row) => row.isEnabled) ?? null;
  if (serving.length === 0) {
    return { label: "Not set up", dot: "bg-ink-muted/60", text: "text-ink-muted", names: "" };
  }
  if (!enabled) {
    return { label: "Configured, disabled", dot: "bg-ink-muted/60", text: "text-ink-muted", names: friendlyProviderName(serving[0]!) };
  }
  const status = CREDENTIAL_STATUS[enabled.credentialStatus] ?? CREDENTIAL_STATUS.unvalidated!;
  return {
    label: status.word,
    dot: status.dot,
    text: status.text,
    names: friendlyProviderName(enabled),
  };
}

/* --------------------------- mode selection --------------------------------- */

function ModeSelector({
  onSelect,
  configured,
  switching,
  error,
}: {
  onSelect: (mode: RuntimeMode) => void;
  configured: boolean;
  switching: boolean;
  error?: ApiError;
}) {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center justify-center gap-3 text-xs text-ink-muted" aria-label="Configuration steps">
        {["Choose mode", "Configure credentials", "Verify & enable"].map((step, index) => (
          <span key={step} className="flex items-center gap-3">
            <span className={`flex h-6 w-6 items-center justify-center rounded-full border ${index === 0 ? "border-emerald-400 bg-emerald-400 text-emerald-950" : "border-line text-ink-muted"}`}>
              {index + 1}
            </span>
            {step}
            {index < 2 ? <span aria-hidden>→</span> : null}
          </span>
        ))}
      </div>
      <h1 className="text-center font-display text-2xl font-semibold tracking-tight text-ink">
        Configure your preferred AI model providers
      </h1>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-3xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold text-ink">Pre-configured Mode (Fixed Providers)</h2>
          <p className="mt-2 text-sm text-ink-muted">
            One native realtime agent handles voice, understanding and speech. The
            model is fixed by the administrator — you only add a credential.
          </p>
          <div className="mt-5 grid grid-cols-2 gap-3">
            {REALTIME_PROVIDERS.map((spec) => (
              <div key={spec.providerName} className={`flex flex-col items-center gap-2 rounded-2xl border border-line bg-raised/40 p-3 text-center ${spec.modelId && isRealtimeRoomProvider(spec.providerName) ? "" : "opacity-50"}`}>
                <MonogramTile providerName={spec.providerName} monogram={spec.monogram} />
                <span className="text-xs text-ink">{spec.title}</span>
                {spec.modelId && isRealtimeRoomProvider(spec.providerName) ? null : (
                  <span className="text-[10px] text-ink-muted">Unavailable</span>
                )}
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={() => onSelect("realtime")}
            disabled={switching}
            className={`${PRIMARY_PILL} mt-6 w-full justify-center`}
          >
            {switching ? "Switching…" : "Choose pre-configured"}
          </button>
        </section>
        <section className="rounded-3xl border border-line bg-surface p-6">
          <h2 className="font-display text-lg font-semibold text-ink">Advanced Mode (Custom Providers)</h2>
          <p className="mt-2 text-sm leading-relaxed text-ink-muted">
            You can customize your preferred ASR, LLM, TTS and scorer providers in
            this mode. Each capability gets its own provider tag, API key, Base URL
            and exact model ID.
          </p>
          <button
            type="button"
            onClick={() => onSelect("custom")}
            disabled={switching}
            className={`${PRIMARY_PILL} mt-6 w-full justify-center`}
          >
            {switching ? "Switching…" : "Choose advanced"}
          </button>
        </section>
      </div>
      {configured ? (
        <p className="text-center text-xs text-ink-muted" role="status">
          Saved configurations are kept — switching modes never deletes them.
        </p>
      ) : null}
      {error ? (
        <p className="text-center text-xs text-red-400" role="alert">
          {error.message}
        </p>
      ) : null}
    </div>
  );
}

interface PreconfiguredModePanelProps {
  rows: ProviderConfigSummary[];
  pending: string | null;
  actionError: Record<string, ApiError>;
  probeByRow: Record<string, ConfigurationProbeResult>;
  onProbe: (row: ProviderConfigSummary) => void;
  onPatch: (row: ProviderConfigSummary, patch: Record<string, unknown>, key: string) => Promise<boolean>;
  onDelete: (row: ProviderConfigSummary) => void;
  onAddRealtime: (providerName: string, apiKey: string | null) => Promise<boolean>;
}

function PreconfiguredModePanel(props: PreconfiguredModePanelProps) {
  const [formFor, setFormFor] = useState<string | null>(null);
  return (
    <section aria-labelledby="preconfigured-heading" className="rounded-3xl border border-line bg-surface p-5 sm:p-6">
      <h2 id="preconfigured-heading" className="font-display text-lg font-semibold text-ink">
        Pre-configured Realtime Agents
      </h2>
      <p className="mt-1 text-sm text-ink-muted">
        Pick one native agent. Its model is fixed by the administrator; only a
        credential is required. The deployed LiveKit room runs Gemini Live,
        OpenAI realtime, or ElevenLabs&apos; OpenAI-compatible realtime wire.
        Fish Audio is unavailable there: its LiveKit support is a Python
        STT+TTS cascade, not Live 3 full duplex.
      </p>
      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        {REALTIME_PROVIDERS.map((spec) => {
          // Only a row that actually serves `realtime` is a configured agent:
          // the same provider may also have LLM/ASR/TTS rows, which must not
          // be shown here (their probe result has no realtime capability).
          const configured = props.rows.find(
            (row) =>
              row.providerType === "preset" &&
              row.providerName === spec.providerName &&
              Boolean(row.capabilities.realtime),
          );
          const available =
            Boolean(spec.modelId) && isRealtimeRoomProvider(spec.providerName);
          return (
            <div key={spec.providerName} className="rounded-2xl border border-line bg-raised/40 p-4">
              <div className="flex items-start gap-3">
                <MonogramTile providerName={spec.providerName} monogram={spec.monogram} />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-ink">{spec.title}</p>
                  <p className="mt-0.5 text-xs text-ink-muted">{spec.note}</p>
                  {spec.modelId ? (
                    <p className="mt-1 text-xs text-ink-soft">Model: <code className="rounded bg-surface px-1.5 py-0.5">{spec.modelId}</code></p>
                  ) : null}
                  {configured ? (
                    <p className={`mt-1 text-xs ${CREDENTIAL_STATUS[configured.credentialStatus]?.text ?? "text-amber-300"}`}>
                      {CREDENTIAL_STATUS[configured.credentialStatus]?.word ?? "Not validated yet"} · {configured.isEnabled ? "enabled" : "disabled"}
                    </p>
                  ) : null}
                </div>
              </div>
              {configured ? (
                <ConfiguredRealtimeRow row={configured} {...props} />
              ) : formFor === spec.providerName && available ? (
                <FixedKeyForm
                  providerName={spec.providerName}
                  modelId={spec.modelId!}
                  formKey={`realtime:${spec.providerName}`}
                  pending={props.pending}
                  actionError={props.actionError}
                  onSubmit={async (apiKey) => {
                    const ok = await props.onAddRealtime(spec.providerName, apiKey);
                    if (ok) setFormFor(null);
                    return ok;
                  }}
                  onCancel={() => setFormFor(null)}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => setFormFor(spec.providerName)}
                  disabled={!available || props.pending !== null}
                  className={`${GHOST_PILL} mt-4 w-full justify-center`}
                >
                  {available ? "Set up" : "Unavailable"}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ConfiguredRealtimeRow({
  row,
  pending,
  actionError,
  probeByRow,
  onProbe,
  onPatch,
  onDelete,
}: {
  row: ProviderConfigSummary;
  pending: string | null;
  actionError: Record<string, ApiError>;
  probeByRow: Record<string, ConfigurationProbeResult>;
  onProbe: (row: ProviderConfigSummary) => void;
  onPatch: (row: ProviderConfigSummary, patch: Record<string, unknown>, key: string) => Promise<boolean>;
  onDelete: (row: ProviderConfigSummary) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [editingKey, setEditingKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const rowId = row.userProviderConfigurationId;
  const fullProbe = probeByRow[rowId];
  const probe = fullProbe?.capabilities.find((result) => result.capability === "realtime") ?? null;
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-line pt-3">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => onProbe(row)} disabled={pending !== null} className={GHOST_PILL}>Test capability</button>
        <button
          type="button"
          onClick={() => void onPatch(row, { isEnabled: !row.isEnabled }, `${rowId}:enable`)}
          disabled={pending !== null}
          className={GHOST_PILL}
        >
          {row.isEnabled ? "Disable" : "Enable"}
        </button>
        <button
          type="button"
          onClick={() => { setKeyDraft(""); setEditingKey((current) => !current); }}
          disabled={pending !== null}
          className={GHOST_PILL}
        >
          Replace key
        </button>
        {!confirm ? (
          <button type="button" onClick={() => setConfirm(true)} disabled={pending !== null} className={DANGER_PILL}>Delete</button>
        ) : (
          <>
            <button type="button" onClick={() => onDelete(row)} disabled={pending !== null} className={DANGER_PILL}>Confirm delete</button>
            <button type="button" onClick={() => setConfirm(false)} className={GHOST_PILL}>Keep</button>
          </>
        )}
      </div>
      {editingKey ? (
        <form
          className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!keyDraft.trim()) return;
            void onPatch(row, { apiKey: keyDraft.trim() }, `${rowId}:key`).then((ok) => {
              if (ok) setEditingKey(false);
            });
          }}
        >
          <span className={LABEL_CLASS}>Realtime API key</span>
          <input
            type="password"
            value={keyDraft}
            onChange={(event) => setKeyDraft(event.target.value)}
            className={FIELD_CLASS}
            placeholder="Paste a new provider API key"
            autoComplete="off"
            maxLength={4096}
            aria-label="Replacement realtime API key"
          />
          {actionError[`${rowId}:key`] ? (
            <p className="text-xs text-red-400">{actionError[`${rowId}:key`]!.message}</p>
          ) : null}
          <div className="flex gap-2">
            <button type="submit" disabled={pending !== null || !keyDraft.trim()} className={PRIMARY_PILL}>
              Save key
            </button>
            <button type="button" onClick={() => setEditingKey(false)} className={GHOST_PILL}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
      {fullProbe ? (
        <div className="rounded-xl border border-line bg-surface p-3">
          <span className={LABEL_CLASS}>Last test result</span>
          <ProbeResultView result={probe} capability="realtime" />
        </div>
      ) : null}
      {actionError[`${rowId}:probe`] ? (
        <p className="text-xs text-red-400">
          {actionError[`${rowId}:probe`]!.message}
        </p>
      ) : null}
      {actionError[`${rowId}:enable`] ? (
        <p className="text-xs text-red-400">{actionError[`${rowId}:enable`]!.message}</p>
      ) : null}
    </div>
  );
}

function FixedKeyForm({
  providerName,
  modelId,
  formKey,
  pending,
  actionError,
  onSubmit,
  onCancel,
}: {
  providerName: string;
  modelId: string;
  formKey: string;
  pending: string | null;
  actionError: Record<string, ApiError>;
  onSubmit: (apiKey: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="mt-4 flex flex-col gap-3 rounded-xl border border-emerald-400/40 bg-surface p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!apiKey.trim()) { setError("An API key is required."); return; }
        void onSubmit(apiKey.trim());
      }}
    >
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-ink">Set up {providerName}</span>
        <button type="button" onClick={onCancel} className={GHOST_PILL}>Cancel</button>
      </div>
      <p className="text-xs text-ink-muted">Fixed model: <code className="rounded bg-raised px-1.5 py-0.5">{modelId}</code></p>
      <label className="flex flex-col gap-1">
        <span className="text-xs text-ink-muted">API key</span>
        <input
          type="password"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          className={FIELD_CLASS}
          placeholder="Paste the provider API key"
          autoComplete="off"
          maxLength={4096}
          aria-label={`API key for ${providerName}`}
        />
      </label>
      {error ? <p className="text-xs text-red-400">{error}</p> : null}
      {actionError[formKey] ? <p className="text-xs text-red-400">{actionError[formKey]!.message}</p> : null}
      <button type="submit" disabled={pending !== null} className={PRIMARY_PILL}>Save configuration</button>
    </form>
  );
}

/* --------------------------- shared presentation ----------------------------- */

/** Subtle monogram tiles — clean initials, no trademark artwork. */
const MONOGRAM_TILE: Record<string, string> = {
  google: "border-sky-400/30 bg-sky-400/10 text-sky-300",
  openai: "border-line bg-raised text-ink-soft",
};

function MonogramTile({ providerName, monogram }: { providerName: string; monogram: string }) {
  return (
    <span
      aria-hidden
      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border text-sm font-bold tracking-wide ${MONOGRAM_TILE[providerName] ?? "border-line bg-raised text-ink-soft"}`}
    >
      {monogram}
    </span>
  );
}

/** Two-letter monogram used in Advanced mode provider tags. */
function providerMonogram(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

function ProviderTag({
  label,
  selected,
  dimmed,
  onClick,
}: {
  label: string;
  selected: boolean;
  dimmed: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      disabled={dimmed}
      className={`inline-flex items-center gap-2 rounded-full border px-3 py-2 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400 ${
        dimmed
          ? "cursor-not-allowed border-line bg-surface/40 text-ink-muted opacity-40"
          : selected
            ? "border-emerald-400 bg-emerald-400/10 text-ink"
            : "cursor-pointer border-line bg-surface text-ink-soft hover:border-emerald-400/70 hover:text-ink"
      }`}
    >
      <span
        aria-hidden
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[10px] font-bold tracking-wide ${
          selected ? "border-emerald-400/50 bg-emerald-400/15 text-emerald-300" : "border-line bg-raised text-ink-soft"
        }`}
      >
        {providerMonogram(label)}
      </span>
      {label}
    </button>
  );
}

function OptionCardHeader({
  id,
  title,
  badge,
  subtitle,
}: {
  id: string;
  title: string;
  badge: string;
  subtitle: string;
}) {
  return (
    <div className="flex flex-col gap-2 p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={id} className="font-display text-lg font-semibold tracking-tight text-ink">
          {title}
        </h2>
        <span className="rounded-full border border-line bg-raised px-2.5 py-1 text-xs font-medium text-ink-muted">
          {badge}
        </span>
      </div>
      <p className="text-sm text-ink-muted">{subtitle}</p>
    </div>
  );
}

/* --------------------------------- section ---------------------------------- */

type SectionMeta = (typeof CAPABILITY_SECTIONS)[number];

interface CapabilitySectionProps {
  section: SectionMeta;
  rows: ProviderConfigSummary[];
  collapsed: boolean;
  onToggle: () => void;
  modelsByRow: Record<string, RowModelList>;
  voicesByRow: Record<string, VoiceListState>;
  onLoadVoices: (
    row: ProviderConfigSummary,
    modelId?: string,
    language?: VoiceLanguage,
  ) => Promise<VoiceListState>;
  probeByRow: Record<string, ConfigurationProbeResult>;
  pending: string | null;
  actionError: Record<string, ApiError>;
  onFindModels: (row: ProviderConfigSummary) => void;
  onProbe: (row: ProviderConfigSummary) => void;
  onPatch: (
    row: ProviderConfigSummary,
    patch: Record<string, unknown>,
    key: string,
  ) => Promise<boolean>;
  onDelete: (row: ProviderConfigSummary) => void;
  onSetActive: (row: ProviderConfigSummary, capability: Capability) => void;
  onCreated: (created: ProviderConfigSummary) => void;
}

function CapabilitySection(props: CapabilitySectionProps) {
  const { section, rows, collapsed, onToggle } = props;
  const serving = useMemo(
    () => rows.filter((row) => row.capabilities[section.capability]),
    [rows, section.capability],
  );
  const readiness = readinessFor(rows, section.capability);
  // runAction stores a failed activation under the row the candidate picked.
  // Surface it here; rows are refreshed only on success, so the selector
  // still shows the previously active configuration after a failure.
  const activeError = serving
    .map((row) => props.actionError[`${row.userProviderConfigurationId}:active:${section.capability}`])
    .find((error) => error !== undefined);

  return (
    <section
      id={`capability-${section.capability}`}
      className="border-b border-line"
      aria-labelledby={`${section.capability}-heading`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="flex w-full cursor-pointer items-center gap-4 p-5 text-left outline-none transition-colors hover:bg-raised/40 focus-visible:ring-2 focus-visible:ring-emerald-400 sm:p-6"
      >
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-line bg-raised text-ink-soft">
          <section.Icon className="h-5 w-5" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span id={`${section.capability}-heading`} className="font-display text-lg font-semibold tracking-tight text-ink">
              {section.title}
            </span>
            <span className={`flex items-center gap-1.5 rounded-full border border-line px-2.5 py-0.5 text-xs font-medium ${readiness.text}`}>
              <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${readiness.dot}`} />
              {readiness.names ? `${readiness.names} · ${readiness.label}` : readiness.label}
            </span>
          </span>
          <span className="mt-1 block text-sm text-ink-muted">{section.role}</span>
        </span>
        <span aria-hidden className={`shrink-0 text-ink-muted transition-transform ${collapsed ? "" : "rotate-180"}`}>
          ▾
        </span>
      </button>

      {!collapsed ? (
        <div className="flex flex-col gap-4 border-t border-line p-5 sm:p-6">
          {serving.length > 1 ? (
            <label className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-raised/40 px-4 py-3 text-xs text-ink-muted">
              Active configuration
              <select
                aria-label={`Active configuration for ${section.title}`}
                value={
                  serving.find((row) => row.resolvedFor.includes(section.capability))
                    ?.userProviderConfigurationId ?? ""
                }
                onChange={(event) => {
                  const row = serving.find((r) => r.userProviderConfigurationId === event.target.value);
                  if (row) props.onSetActive(row, section.capability);
                }}
                disabled={props.pending !== null}
                className="h-9 rounded-full border border-line bg-surface px-4 text-xs text-ink outline-none focus:border-emerald-400/70">
                <option value="">None selected</option>
                {serving.map((row) => (
                  <option key={row.userProviderConfigurationId} value={row.userProviderConfigurationId}>
                    {row.providerName} · {row.capabilities[section.capability]?.modelId}
                  </option>
                ))}
              </select>
              <span>One active per capability; the newest saved is active by default.</span>
              {activeError ? (
                <span className="block w-full text-xs text-red-400" role="alert">{activeError.message}</span>
              ) : null}
            </label>
          ) : null}
          {serving.length === 0 ? (
            <p className="rounded-xl border border-dashed border-line bg-surface/50 px-4 py-3 text-sm text-ink-muted">
              No configuration serves this capability yet. Pick a provider tag below.
            </p>
          ) : (
            serving.map((row) => (
              <ConfigurationRowCard
                key={row.userProviderConfigurationId}
                row={row}
                capability={section.capability}
                modelsByRow={props.modelsByRow}
                voicesByRow={props.voicesByRow}
                onLoadVoices={props.onLoadVoices}
                probeByRow={props.probeByRow}
                pending={props.pending}
                actionError={props.actionError}
                onFindModels={props.onFindModels}
                onProbe={props.onProbe}
                onPatch={props.onPatch}
                onDelete={props.onDelete}
              />
            ))
          )}
          <AddProviderArea
            capability={section.capability}
            rows={props.rows}
            onCreated={props.onCreated}
          />
        </div>
      ) : null}
    </section>
  );
}

/* ------------------------------- row detail --------------------------------- */

interface ConfigurationRowCardProps extends Omit<CapabilitySectionProps, "section" | "rows" | "collapsed" | "onToggle" | "onCreated" | "onSetActive"> {
  row: ProviderConfigSummary;
  capability: Capability;
}

function ConfigurationRowCard({
  row,
  capability,
  modelsByRow,
  voicesByRow,
  onLoadVoices,
  probeByRow,
  pending,
  actionError,
  onFindModels,
  onProbe,
  onPatch,
  onDelete,
}: ConfigurationRowCardProps) {
  const rowId = row.userProviderConfigurationId;
  const servingCapability = row.capabilities[capability];
  const [editingModel, setEditingModel] = useState(false);
  const [modelDraft, setModelDraft] = useState(servingCapability?.modelId ?? "");
  const [voiceDraft, setVoiceDraft] = useState(servingCapability?.voiceId ?? "");
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("en");
  const [editingKey, setEditingKey] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  const credentials = CREDENTIAL_STATUS[row.credentialStatus] ?? CREDENTIAL_STATUS.unvalidated!;
  const suggestions = suggestionsFor(capability, row.providerType === "preset" ? row.providerName : null);
  // The editor always opens with a fresh list load ("Change" triggers
  // discovery), so an absent entry renders as loading until it lands.
  const rawList = modelsByRow[rowId] ?? { state: "loading" as const, result: null };
  const list = resolveModelList(rawList, suggestions, capability, row.providerType);
  const probe = probeByRow[rowId];
  const probeForCapability = probe?.capabilities.find((r) => r.capability === capability);
  const noteById = new Map(suggestions.map((s) => [s.modelId, s.note] as const));
  // Manual entry is the honest last resort: a custom endpoint whose gateway
  // exposes no model list and has no catalogue. Presets always have one of
  // the two, so they never ask the user to type an ID.
  const allowManual = row.providerType === "custom" && list.state === "failed";
  const savedModelId = servingCapability?.modelId ?? "";
  const savedVoiceId = servingCapability?.voiceId ?? "";
  const isTts = capability === "tts";
  const voiceState = voicesByRow[rowId] ?? IDLE_VOICE_LIST;

  const modelBusy = pending === `${rowId}:model` || rawList.state === "loading";

  return (
    <article className="rounded-2xl border border-line bg-raised/40 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="rounded-full border border-line bg-surface px-3 py-1 text-sm font-medium text-ink">
            {friendlyProviderName(row)}
          </span>
          <span className="rounded-full bg-surface px-2.5 py-1 text-xs text-ink-muted">
            {row.providerType === "preset" ? "Preset" : "Custom endpoint"}
          </span>
          {row.baseUrl ? (
            <span className="max-w-full truncate rounded-full bg-surface px-2.5 py-1 text-xs text-ink-muted">
              {row.baseUrl}
            </span>
          ) : null}
        </div>
        <span className={`flex shrink-0 items-center gap-1.5 text-xs font-medium ${credentials.text}`} title={credentials.hint}>
          <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${credentials.dot}`} />
          {credentials.word}
        </span>
      </div>

      {/* Model */}
      <div className="mt-4">
        <span className={LABEL_CLASS}>Model ({CAPABILITY_LABELS[capability]})</span>
        {!editingModel ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <code className="rounded-full bg-surface px-3 py-1.5 text-sm text-ink">
              {savedModelId}
            </code>
            {isTts ? (
              <span className="rounded-full bg-surface px-2.5 py-1.5 text-xs text-ink-muted">
                Voice: {savedVoiceId || "Provider default"}
              </span>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setModelDraft(savedModelId);
                setVoiceDraft(savedVoiceId);
                setEditingModel(true);
                onFindModels(row);
                if (isTts) void onLoadVoices(row, savedModelId, voiceLanguage);
              }}
              disabled={pending !== null}
              className={GHOST_PILL}
            >
              Change
            </button>
          </div>
        ) : (
          <form
            className="mt-1.5 flex flex-col gap-2"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!modelDraft.trim()) return;
              // A voice is capability-scoped: omit it when the provider
              // default is chosen so no stale id survives.
              const nextCapabilities = {
                ...row.capabilities,
                [capability]: {
                  modelId: modelDraft.trim(),
                  ...(isTts && voiceDraft ? { voiceId: voiceDraft } : {}),
                },
              };
              const ok = await onPatch(row, { capabilities: nextCapabilities }, `${rowId}:model`);
              if (ok) setEditingModel(false);
            }}
          >
            <div className="flex flex-col gap-2 sm:flex-row">
              {list.state === "ready" ? (
                <select
                  value={modelDraft}
                  onChange={(event) => {
                    const next = event.target.value;
                    setModelDraft(next);
                    // Voices belong to a model: reset to default and reload
                    // the catalogue for the newly selected model.
                    setVoiceDraft("");
                    if (isTts && next) void onLoadVoices(row, next, voiceLanguage);
                  }}
                  className={FIELD_CLASS}
                  aria-label={`Model for ${CAPABILITY_LABELS[capability]}`}
                >
                  <option value="" disabled>
                    Select a model…
                  </option>
                  {savedModelId && !list.models.includes(savedModelId) ? (
                    <option value={savedModelId}>{savedModelId} (currently saved)</option>
                  ) : null}
                  {list.models.map((id) => (
                    <option key={id} value={id}>
                      {noteById.get(id) ? `${id} (${noteById.get(id)})` : id}
                    </option>
                  ))}
                </select>
              ) : allowManual ? (
                <input
                  value={modelDraft}
                  onChange={(event) => {
                    setModelDraft(event.target.value);
                    setVoiceDraft("");
                  }}
                  onBlur={() => {
                    if (isTts && modelDraft.trim())
                      void onLoadVoices(row, modelDraft.trim(), voiceLanguage);
                  }}
                  className={FIELD_CLASS}
                  placeholder="Exact provider model ID"
                  aria-label={`Model ID for ${CAPABILITY_LABELS[capability]}`}
                  maxLength={200}
                />
              ) : (
                <div className="flex h-11 items-center gap-2 rounded-full bg-raised px-5 text-sm text-ink-muted">
                  {list.state === "loading" ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                      Loading the model list…
                    </>
                  ) : (
                    "The model list is not loaded yet."
                  )}
                </div>
              )}
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={modelBusy || pending !== null || (list.state === "ready" && !modelDraft)}
                  className={PRIMARY_PILL}
                >
                  {modelBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Check className="h-4 w-4" aria-hidden />}
                  Save model
                </button>
                <button type="button" onClick={() => setEditingModel(false)} className={GHOST_PILL}>
                  Cancel
                </button>
              </div>
            </div>
            {isTts && isFishVoiceTarget(row.providerName, row.baseUrl) ? (
              <label className="flex flex-col gap-1">
                <span className={LABEL_CLASS}>Voice language</span>
                <select
                  value={voiceLanguage}
                  onChange={(event) => {
                    const next = event.target.value as VoiceLanguage;
                    setVoiceLanguage(next);
                    setVoiceDraft("");
                    void onLoadVoices(row, savedModelId || modelDraft, next);
                  }}
                  className={FIELD_CLASS}
                  aria-label="Voice language"
                >
                  {VOICE_LANGUAGES.map((code) => (
                    <option key={code} value={code}>
                      {VOICE_LANGUAGE_LABELS[code]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {isTts ? (
              <label className="flex flex-col gap-1">
                <span className={LABEL_CLASS}>Voice</span>
                {voiceState.state === "ready" ? (
                  <select
                    value={voiceDraft}
                    onChange={(event) => setVoiceDraft(event.target.value)}
                    className={FIELD_CLASS}
                    aria-label="Voice"
                  >
                    <option value="">Provider default</option>
                    {voiceDraft && !voiceState.voices.some((voice) => voice.id === voiceDraft) ? (
                      <option value={voiceDraft}>{voiceDraft} (currently saved)</option>
                    ) : null}
                    {voiceState.voices.map((voice) => (
                      <option key={voice.id} value={voice.id}>{voice.label}</option>
                    ))}
                  </select>
                ) : voiceState.state === "loading" ? (
                  <div className="flex h-11 items-center gap-2 rounded-full bg-raised px-5 text-sm text-ink-muted">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                    Loading voices…
                  </div>
                ) : (
                  <div className="flex h-11 items-center rounded-full bg-raised px-5 text-sm text-ink-muted">
                    Voice list unavailable — the saved voice or provider default will be used.
                  </div>
                )}
                {voiceState.note ? <span className="text-xs text-amber-300">{voiceState.note}</span> : null}
              </label>
            ) : null}
            {list.state === "ready" && list.source === "discovery" ? (
              <p className="text-xs text-ink-muted">
                {list.models.length} models loaded from the provider&apos;s list.
                {list.models.includes(savedModelId) ? " The saved model is in the list." : ""}
              </p>
            ) : null}
            {list.note ? <p className="text-xs text-amber-300">{list.note}</p> : null}
            {list.state === "failed" ? (
              <div>
                <button
                  type="button"
                  onClick={() => onFindModels(row)}
                  disabled={modelBusy || pending !== null}
                  className={GHOST_PILL}
                >
                  <RefreshCw className="h-4 w-4" aria-hidden />
                  Load models
                </button>
              </div>
            ) : null}
            {actionError[`${rowId}:model`] ? (
              <p className="text-xs text-red-400">{actionError[`${rowId}:model`]!.message}</p>
            ) : null}
          </form>
        )}
      </div>

      {/* Credential */}
      <div className="mt-3">
        <span className={LABEL_CLASS}>API key</span>
        {!editingKey ? (
          <div className="mt-1.5 flex items-center gap-3">
            <span className="text-sm text-ink-soft">Stored — write-only, never shown again.</span>
            <button type="button" onClick={() => { setKeyDraft(""); setEditingKey(true); }} className={GHOST_PILL}>
              Replace key
            </button>
          </div>
        ) : (
          <form
            className="mt-1.5 flex flex-col gap-2 sm:flex-row"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!keyDraft.trim()) return;
              const ok = await onPatch(row, { apiKey: keyDraft.trim() }, `${rowId}:key`);
              if (ok) { setEditingKey(false); setKeyDraft(""); }
            }}
          >
            <input
              type="password"
              value={keyDraft}
              onChange={(event) => setKeyDraft(event.target.value)}
              className={`${FIELD_CLASS} font-mono`}
              placeholder="Paste the new API key"
              aria-label="New API key"
              autoComplete="off"
              maxLength={4096}
            />
            <div className="flex gap-2">
              <button type="submit" disabled={pending !== null} className={PRIMARY_PILL}>
                Save key
              </button>
              <button type="button" onClick={() => setEditingKey(false)} className={GHOST_PILL}>
                Cancel
              </button>
            </div>
            {actionError[`${rowId}:key`] ? (
              <p className="text-xs text-red-400">{actionError[`${rowId}:key`]!.message}</p>
            ) : null}
          </form>
        )}
      </div>

      {/* Probe result */}
      {probe ? (
        <div className="mt-4 rounded-xl border border-line bg-surface p-3">
          <span className={LABEL_CLASS}>Last test result</span>
          <ProbeResultView result={probeForCapability ?? null} capability={capability} />
        </div>
      ) : null}

      {/* Actions */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => onProbe(row)}
          disabled={pending !== null}
          className={GHOST_PILL}
        >
          {pending === `${rowId}:probe` ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Check className="h-4 w-4" aria-hidden />}
          Test {CAPABILITY_LABELS[capability]} capability
        </button>
        <button
          type="button"
          onClick={() => onPatch(row, { isEnabled: !row.isEnabled }, `${rowId}:enable`)}
          disabled={pending !== null}
          className={GHOST_PILL}
        >
          {row.isEnabled ? "Disable" : "Enable"}
        </button>
        {!showDeleteConfirm ? (
          <button type="button" onClick={() => setShowDeleteConfirm(true)} disabled={pending !== null} className={DANGER_PILL}>
            <Trash2 className="h-4 w-4" aria-hidden />
            Delete
          </button>
        ) : (
          <>
            <button type="button" onClick={() => onDelete(row)} disabled={pending !== null} className={DANGER_PILL}>
              {pending === `${rowId}:delete` ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Confirm delete
            </button>
            <button type="button" onClick={() => setShowDeleteConfirm(false)} className={GHOST_PILL}>
              Keep
            </button>
          </>
        )}
      </div>
      {actionError[`${rowId}:enable`] ? (
        <p className="mt-2 text-xs text-red-400">{actionError[`${rowId}:enable`]!.message}</p>
      ) : null}
      {actionError[`${rowId}:delete`] ? (
        <p className="mt-2 text-xs text-red-400">{actionError[`${rowId}:delete`]!.message}</p>
      ) : null}
      {actionError[`${rowId}:probe`] ? (
        <p className="mt-2 text-xs text-red-400">{actionError[`${rowId}:probe`]!.message}</p>
      ) : null}
      <p className="mt-3 text-xs text-ink-muted">
        Updated {row.updatedAt.slice(0, 10)} ·{" "}
        {row.isEnabled ? "Enabled" : "Disabled"}
      </p>
    </article>
  );
}

const PROBE_STATUS_WORDS: Record<CapabilityProbeResult["status"], { word: string; text: string; dot: string }> = {
  validated: { word: "Validated", text: "text-emerald-400", dot: "bg-emerald-400" },
  failed: { word: "Failed", text: "text-red-400", dot: "bg-red-400" },
  skipped: { word: "Skipped", text: "text-amber-300", dot: "bg-amber-400" },
};

function ProbeResultView({
  result,
  capability,
}: {
  result: CapabilityProbeResult | null;
  capability: Capability;
}) {
  if (!result) {
    // Only reachable for a row that does not serve this capability — which the
    // capability filters now prevent. Keep the copy neutral if it ever shows.
    return <p className="mt-1 text-xs text-ink-muted">Run the test to verify this capability.</p>;
  }
  const status = PROBE_STATUS_WORDS[result.status];
  return (
    <div className="mt-1.5 flex flex-col gap-1">
      <span className={`flex items-center gap-1.5 text-sm font-medium ${status.text}`}>
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
        {status.word}
        {result.selectedModelAccepted === true ? " — selected model accepted" : null}
        {result.selectedModelAccepted === false ? " — selected model not accepted" : null}
      </span>
      {result.detail ? <p className="text-xs text-ink-muted">{result.detail}</p> : null}
      {result.status === "failed" ? (
        <p className="text-xs text-red-300">
          Fix the configuration and test again; a failed test blocks enabling this capability.
        </p>
      ) : null}
      {result.status === "skipped" ? (
        <p className="text-xs text-amber-300">
          {capability === "realtime"
            ? "Native realtime sessions are verified with the realtime interview runtime; the configuration is stored unchanged in the meantime."
            : "This preset needs its native-protocol adapter before the test can run; the stored status is untouched until then."}
        </p>
      ) : null}
    </div>
  );
}

/* -------------------------------- add provider ------------------------------- */

function AddProviderArea({
  capability,
  rows,
  onCreated,
}: {
  capability: Capability;
  rows: ProviderConfigSummary[];
  onCreated: (created: ProviderConfigSummary) => void;
}) {
  const [mode, setMode] = useState<"idle" | "preset" | "custom">("idle");
  const [presetName, setPresetName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelId, setModelId] = useState("");
  const [list, setList] = useState<ModelListState>(IDLE_MODEL_LIST);
  const [voiceId, setVoiceId] = useState("");
  const [voices, setVoices] = useState<VoiceListState>(IDLE_VOICE_LIST);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("en");
  // Add-form voice requests are keyed to this form's target; a response from
  // a previous target/model must never overwrite the current options (PR #14).
  const voiceRequestRef = useRef(0);
  const [pendingCreate, setPendingCreate] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  // Saved providers collapse: once a preset serves this capability it is
  // removed from the tag list, so it can never be added twice.
  const presetsForCapability = useMemo(() => {
    const configured = new Set(
      rows
        .filter((row) => row.providerType === "preset" && row.capabilities[capability])
        .map((row) => row.providerName),
    );
    return PRESET_ADAPTERS.filter(
      (preset) => preset.capabilities.includes(capability) && !configured.has(preset.providerName),
    );
  }, [capability, rows]);
  const chosenPreset = presetName
    ? PRESET_ADAPTERS.find((p) => p.providerName === presetName) ?? null
    : null;
  const catalogue =
    mode === "preset" && chosenPreset ? suggestionsFor(capability, chosenPreset.providerName) : [];
  const noteById = new Map(catalogue.map((s) => [s.modelId, s.note] as const));
  const fishVoices =
    capability === "tts" &&
    (mode === "preset" && chosenPreset
      ? isFishVoiceTarget(chosenPreset.providerName, null)
      : isFishVoiceTarget(name.trim(), baseUrl.trim()));

  function reset() {
    voiceRequestRef.current += 1;
    setMode("idle");
    setPresetName(null);
    setName("");
    setBaseUrl("");
    setApiKey("");
    setModelId("");
    setList(IDLE_MODEL_LIST);
    setVoiceId("");
    setVoices(IDLE_VOICE_LIST);
    setVoiceLanguage("en");
    setError(null);
  }

  /** Any target change invalidates the loaded list — it belongs to the key. */
  function invalidateList() {
    voiceRequestRef.current += 1;
    setList(IDLE_MODEL_LIST);
    setVoiceId("");
    setVoices(IDLE_VOICE_LIST);
    setVoiceLanguage("en");
  }

  /**
   * Once the API key is entered, the provider's model list loads through the
   * transient discovery endpoint and the user picks from it. Manual entry is
   * only offered for custom endpoints whose gateway exposes no list and has
   * no catalogue.
   */
  async function loadList(): Promise<ModelListState> {
    const trimmedKey = apiKey.trim();
    const isPreset = mode === "preset" && chosenPreset !== null;
    if (!trimmedKey) return IDLE_MODEL_LIST;
    if (!isPreset && (!name.trim() || !baseUrl.trim())) return IDLE_MODEL_LIST;
    setList({ state: "loading", models: [], source: null });
    const response = await callApi<DiscoveryResult>("/api/v1/providers/discover-models", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerType: isPreset ? "preset" : "custom",
        providerName: isPreset ? chosenPreset!.providerName : name.trim(),
        ...(isPreset ? {} : { baseUrl: baseUrl.trim() }),
        apiKey: trimmedKey,
      }),
    });
    const raw: RowModelList = {
      state: "done",
      result: response.ok
        ? response.data
        : { ok: false, errorCode: "provider_error", detail: response.error.message },
    };
    const resolved = resolveModelList(
      raw,
      catalogue,
      capability,
      isPreset ? "preset" : "custom",
    );
    setList(resolved);
    return resolved;
  }

  /** TTS-only: once a model is chosen, list its voices with the pending key. */
  async function loadVoices(model: string, language: VoiceLanguage = voiceLanguage) {
    if (capability !== "tts" || !model.trim()) return;
    const trimmedKey = apiKey.trim();
    const isPreset = mode === "preset" && chosenPreset !== null;
    if (!trimmedKey || (!isPreset && (!name.trim() || !baseUrl.trim()))) return;
    const requestId = ++voiceRequestRef.current;
    setVoices({ state: "loading", voices: [], source: null });
    const response = await callApi<VoiceListResult>("/api/v1/providers/discover-voices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerType: isPreset ? "preset" : "custom",
        providerName: isPreset ? chosenPreset!.providerName : name.trim(),
        ...(isPreset ? {} : { baseUrl: baseUrl.trim() }),
        apiKey: trimmedKey,
        modelId: model.trim(),
        language,
      }),
    });
    const resolved: VoiceListState = response.ok
      ? {
          state: "ready",
          voices: response.data.voices,
          source: response.data.source,
          ...(response.data.note ? { note: response.data.note } : {}),
        }
      : { state: "failed", voices: [], source: null, note: response.error.message };
    if (requestId !== voiceRequestRef.current) return;
    setVoices(resolved);
    // A voice from the previous model cannot be reused for a different model.
    if (resolved.state === "ready" && voiceId && !resolved.voices.some((voice) => voice.id === voiceId)) {
      setVoiceId("");
    }
  }

  async function submit() {
    setError(null);
    if (mode === "preset" && !chosenPreset) return;
    if (mode === "custom" && (!name.trim() || !baseUrl.trim())) {
      setError({ code: "invalid_input", message: "A custom endpoint needs a name and a Base URL." });
      return;
    }
    if (!apiKey.trim()) {
      setError({ code: "missing_credential", message: "An API key is required." });
      return;
    }
    let current = list;
    if (!modelId && current.state !== "ready") {
      current = await loadList();
    }
    if (!modelId && current.state !== "ready") {
      setError({ code: "invalid_input", message: "The model list could not be loaded — fix the error below or enter the model ID manually." });
      return;
    }
    if (!modelId) {
      setError({ code: "invalid_input", message: "Select a model from the list." });
      return;
    }

    setPendingCreate(true);
    const payload = {
      providerType: mode,
      providerName: mode === "preset" ? chosenPreset!.providerName : name.trim(),
      ...(mode === "custom" ? { baseUrl: baseUrl.trim() } : {}),
      apiKey: apiKey.trim(),
      capabilities: {
        [capability]: {
          modelId: modelId.trim(),
          ...(capability === "tts" && voiceId ? { voiceId } : {}),
        },
      },
    };
    const result = await callApi<{ configuration: ProviderConfigSummary }>(
      "/api/v1/providers/configurations",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    );
    setPendingCreate(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    const created = result.data.configuration;
    reset();
    onCreated(created);
  }

  const allowManual = mode === "custom" && list.state === "failed";

  // One tag row, visible in both states: selecting a tag greys out the rest,
  // and saved providers are filtered out of the list entirely.
  const tagRow = (
    <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Provider tags">
      {presetsForCapability.map((preset) => {
        const selected = mode === "preset" && presetName === preset.providerName;
        return (
          <ProviderTag
            key={preset.providerName}
            label={preset.displayName}
            selected={selected}
            dimmed={mode !== "idle" && !selected}
            onClick={() => { setMode("preset"); setPresetName(preset.providerName); }}
          />
        );
      })}
      <ProviderTag
        label="Custom"
        selected={mode === "custom"}
        dimmed={mode !== "idle" && mode !== "custom"}
        onClick={() => setMode("custom")}
      />
    </div>
  );

  if (mode === "idle") {
    return (
      <div className="rounded-2xl border border-line bg-raised/40 p-4 sm:p-5">
        <span className={LABEL_CLASS}>Add a provider for this capability</span>
        {tagRow}
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-emerald-400/40 bg-raised/40 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-ink">
          {mode === "preset" ? `Add ${chosenPreset?.displayName}` : "Add a custom OpenAI-compatible endpoint"}
          <span className="ml-2 text-ink-muted">serving {CAPABILITY_LABELS[capability]}</span>
        </span>
        <button type="button" onClick={reset} className={GHOST_PILL}>
          Cancel
        </button>
      </div>
      {tagRow}

      <div className="mt-4 flex flex-col gap-4 border-t border-line pt-4">
        {mode === "preset" && chosenPreset ? (
          <p className="rounded-xl bg-surface px-4 py-2.5 text-xs text-ink-muted">
            Base URL is the provider&apos;s documented endpoint
            (<code className="text-ink-soft">{chosenPreset.defaultBaseUrl}</code>) — preset
            connections always use it, so it is not editable here.
          </p>
        ) : null}
        {mode === "custom" ? (
          <>
            <label className="flex flex-col gap-1.5">
              <span className={LABEL_CLASS}>Configuration name</span>
              <input value={name} onChange={(e) => { setName(e.target.value); invalidateList(); }} onBlur={() => { if (list.state === "idle" || list.state === "failed") void loadList(); }} className={FIELD_CLASS} placeholder="e.g. my-self-hosted-gateway" maxLength={120} />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={LABEL_CLASS}>Base URL</span>
              <input value={baseUrl} onChange={(e) => { setBaseUrl(e.target.value); invalidateList(); }} onBlur={() => { if (list.state === "idle" || list.state === "failed") void loadList(); }} className={FIELD_CLASS} placeholder="https://your-endpoint.example.com/v1" inputMode="url" maxLength={2048} />
            </label>
          </>
        ) : null}
        <label className="flex flex-col gap-1.5">
          <span className={LABEL_CLASS}>API key</span>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => { setApiKey(e.target.value); invalidateList(); }}
            onBlur={() => { if (list.state === "idle" || list.state === "failed") void loadList(); }}
            className={`${FIELD_CLASS} font-mono`}
            placeholder="Paste the provider API key"
            autoComplete="off"
            maxLength={4096}
          />
          <span className="text-xs text-ink-muted">
            The provider&apos;s model list loads automatically once the key is entered.
          </span>
        </label>
        <div className="flex flex-col gap-1.5">
          <span className={LABEL_CLASS}>Model for {CAPABILITY_LABELS[capability]}</span>
          {list.state === "ready" ? (
            <select
              value={modelId}
              onChange={(e) => {
                setModelId(e.target.value);
                setVoiceId("");
                void loadVoices(e.target.value);
              }}
              className={FIELD_CLASS}
              aria-label={`Model for ${CAPABILITY_LABELS[capability]}`}
            >
              <option value="" disabled>
                Select a model…
              </option>
              {list.models.map((id) => (
                <option key={id} value={id}>
                  {noteById.get(id) ? `${id} (${noteById.get(id)})` : id}
                </option>
              ))}
            </select>
          ) : allowManual ? (
            <input
              value={modelId}
              onChange={(e) => { setModelId(e.target.value); setVoiceId(""); }}
              onBlur={() => void loadVoices(modelId)}
              className={FIELD_CLASS}
              placeholder="Exact provider model ID"
              maxLength={200}
              aria-label={`Model ID for ${CAPABILITY_LABELS[capability]}`}
            />
          ) : (
            <div className="flex h-11 items-center gap-2 rounded-full bg-raised px-5 text-sm text-ink-muted">
              {list.state === "loading" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  Loading the model list…
                </>
              ) : list.state === "failed" ? (
                "The model list could not be loaded."
              ) : (
                "The provider's model list appears here once the API key is entered."
              )}
            </div>
          )}
          {list.state === "ready" && list.source === "discovery" ? (
            <span className="text-xs text-ink-muted">
              {list.models.length} models loaded from the provider&apos;s list — these are the
              exact IDs your account can use.
            </span>
          ) : null}
          {list.note ? <span className="text-xs text-amber-300">{list.note}</span> : null}
          {list.state === "failed" ? (
            <span>
              <button
                type="button"
                onClick={() => void loadList()}
                disabled={pendingCreate}
                className={GHOST_PILL}
              >
                <RefreshCw className="h-4 w-4" aria-hidden />
                Load models
              </button>
            </span>
          ) : null}
        </div>
        {capability === "tts" ? (
          <div className="flex flex-col gap-1.5">
            {fishVoices ? (
              <label className="flex flex-col gap-1">
                <span className={LABEL_CLASS}>Voice language</span>
                <select
                  value={voiceLanguage}
                  onChange={(event) => {
                    const next = event.target.value as VoiceLanguage;
                    setVoiceLanguage(next);
                    setVoiceId("");
                    if (modelId.trim()) void loadVoices(modelId.trim(), next);
                  }}
                  className={FIELD_CLASS}
                  aria-label="Voice language"
                >
                  {VOICE_LANGUAGES.map((code) => (
                    <option key={code} value={code}>
                      {VOICE_LANGUAGE_LABELS[code]}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <span className={LABEL_CLASS}>Voice</span>
            {!modelId ? (
              <div className="flex h-11 items-center rounded-full bg-raised px-5 text-sm text-ink-muted">
                Choose a model to see its voices.
              </div>
            ) : voices.state === "ready" ? (
              <select
                value={voiceId}
                onChange={(e) => setVoiceId(e.target.value)}
                className={FIELD_CLASS}
                aria-label="Voice"
              >
                <option value="">Provider default</option>
                {voices.voices.map((voice) => (
                  <option key={voice.id} value={voice.id}>{voice.label}</option>
                ))}
              </select>
            ) : voices.state === "loading" ? (
              <div className="flex h-11 items-center gap-2 rounded-full bg-raised px-5 text-sm text-ink-muted">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                Loading voices…
              </div>
            ) : (
              <div className="flex h-11 items-center rounded-full bg-raised px-5 text-sm text-ink-muted">
                Voice list unavailable — Provider default will be used.
              </div>
            )}
            {voices.note ? <span className="text-xs text-amber-300">{voices.note}</span> : null}
          </div>
        ) : null}
        {error ? <p className="text-xs text-red-400">{error.message}</p> : null}
        <div className="flex gap-2">
          <button type="button" onClick={submit} disabled={pendingCreate} className={PRIMARY_PILL}>
            {pendingCreate ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Plus className="h-4 w-4" aria-hidden />}
            Save configuration
          </button>
        </div>
        <p className="text-xs text-ink-muted">
          After saving: run the capability test, then enable it for interviews.
        </p>
      </div>
    </div>
  );
}
