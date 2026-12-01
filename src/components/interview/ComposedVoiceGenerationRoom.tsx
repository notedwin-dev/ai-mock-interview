"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { MessageSquare, Mic, MicOff, PhoneOff, Send, X } from "lucide-react";
import {
  GenerationConfirmation,
  type ConfirmableConfig,
} from "@/components/interview/GenerationConfirmation";
import { VoiceRoomPanels, type TranscriptLine } from "@/components/interview/VoiceRoomPanels";
import { useStreamingAudio } from "@/components/interview/use-streaming-audio";
import type { AgentConfig } from "@/lib/interview/agent";
import { startSilenceDetector, type SilenceDetector } from "@/lib/interview/silence-detector";

/**
 * Composed-mode interview generation room. It uses only the caller's custom
 * providers: speech recognition for candidate speech, the interviewer model
 * for turns and speech output for the interviewer's voice. No LiveKit room,
 * token or realtime provider is involved.
 */
interface ChatMessage {
  role: "agent" | "candidate";
  content: string;
}

interface AgentResult {
  reply: string;
  missingFields: string[];
  config: AgentConfig | null;
  ready: boolean;
}

interface ApiError {
  error?: { code: string; message: string };
}

type Mode = "stream" | "batch";

// Six planner fields need the opening answer plus six answers: the final turn
// POSTs 13 messages. Completion retries reuse the saved config and spend no
// extra turn, so no larger budget is needed.
const OPENING = "Let's start planning my interview.";
/** Custom mode requires ASR; the inline typed field stays available. */
const ASR_SETUP_REQUIRED =
  "Speech recognition is not configured for this interview. Set up speech recognition in AI configuration before using the microphone; you can still type your answer.";
type JsonResult<T> = { ok: true; data: T } | { ok: false; message: string; code?: string };

async function postJson<T>(url: string, body: unknown): Promise<JsonResult<T>> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const parsed = (await response.json().catch(() => null)) as (T & ApiError) | null;
    if (!response.ok) {
      return { ok: false, message: parsed?.error?.message ?? "The request could not be completed.", code: parsed?.error?.code };
    }
    return { ok: true, data: parsed as T };
  } catch {
    return { ok: false, message: "The request could not reach the server." };
  }
}

/** Capture 16 kHz 16-bit mono PCM windows from the live microphone stream. */
function startPcmRelay(stream: MediaStream, onPcm: (base64: string) => void): () => void {
  const ctx = new AudioContext({ sampleRate: 16000 });
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (event) => {
    const input = event.inputBuffer.getChannelData(0);
    const pcm = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      pcm[i] = Math.max(-1, Math.min(1, input[i])) * 32767;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    onPcm(btoa(binary));
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  return () => {
    processor.disconnect();
    source.disconnect();
    void ctx.close();
  };
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Quiet-commit grace for streamed speech. A plain
 * provider `final` is NOT decisive: it arms a short timer, any newer draft
 * cancels and re-arms it, and only expiry (or an explicit "Done speaking")
 * submits. A decisive completion from the server's Decisions gate calls
 * `commitNow` directly and cancels the same timer.
 *
 * Exported so the timer/guard rules can be tested without a DOM renderer.
 */
export const QUIET_COMMIT_MS = 1000;

export interface QuietCommitter {
  /** Start (or replace) the grace window for one generation's draft. */
  arm(text: string, id: string): void;
  /** A newer interim/final draft restarts the window with the NEW text. */
  refresh(text: string): void;
  /** Cancel without submitting (mic-off, unmount, provider error). */
  cancel(): void;
  /** Immediate commit (decisive event or manual button); cancels the timer. */
  commitNow(text?: string, id?: string): void;
  isArmed(): boolean;
  armedText(): string;
}

/**
 * Binds a decisive Decisions reply to the provider final it evaluated. The
 * server increments `revision` once per final and echoes it on both the plain
 * and decisive events. A decisive reply for an older utterance or one already
 * submitted must never commit again.
 */
export interface FinalRevisionTracker {
  /** A non-decisive final marks the utterance whose grace is now armed. */
  observe(revision: number): void;
  /** A decisive reply may commit only for the current, unsubmitted revision. */
  canCommit(revision: number): boolean;
  markSubmitted(revision: number): void;
  /** A new server stream restarts revisions at zero. */
  reset(): void;
}

export function createFinalRevisionTracker(): FinalRevisionTracker {
  let current = -1;
  let submitted: number | null = null;
  return {
    observe(revision) {
      current = revision;
    },
    canCommit(revision) {
      return revision === current && submitted !== revision;
    },
    markSubmitted(revision) {
      submitted = revision;
    },
    reset() {
      current = -1;
      submitted = null;
    },
  };
}

/**
 * After a non-decisive provider boundary the quiet timer holds the earlier
 * segment. Google's next interim/final may contain ONLY the new segment, so
 * append it instead of replacing the armed draft. A cumulative transcript that
 * already starts with the armed text is used as-is. With no timer armed this
 * is the normal same-turn cumulative replacement.
 */
export function nextDraftText(incoming: string, armedText: string | null): string {
  const next = incoming.trim();
  if (armedText === null) return next;
  const armed = armedText.trim();
  if (!armed || !next) return next || armed;
  if (next === armed || next.startsWith(`${armed} `)) return next;
  return `${armed} ${next}`;
}

/** Any replacement answer (typed/queued/another path) disarms a pending grace. */
export function clearPendingQuietGrace(committer: QuietCommitter | null): void {
  committer?.cancel();
}

export function createQuietCommitter(
  onCommit: (text: string, id: string) => void,
  options: {
    delayMs?: number;
    schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  } = {},
): QuietCommitter {
  const delayMs = options.delayMs ?? QUIET_COMMIT_MS;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((handle) => clearTimeout(handle));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let text = "";
  let id = "";
  let token = 0;

  function stop() {
    if (timer !== null) cancelTimer(timer);
    timer = null;
    text = "";
    id = "";
    // Invalidates any already-queued timer callback.
    token += 1;
  }

  function arm(nextText: string, nextId: string) {
    stop();
    const trimmed = nextText.trim();
    if (!trimmed || !nextId) return;
    text = trimmed;
    id = nextId;
    const armed = ++token;
    timer = schedule(() => {
      // A cancelled/re-armed generation must never submit twice or submit
      // text that a newer draft replaced.
      if (timer === null || token !== armed) return;
      const committedText = text;
      const committedId = id;
      timer = null;
      text = "";
      id = "";
      onCommit(committedText, committedId);
    }, delayMs);
  }

  return {
    arm,
    refresh(nextText) {
      if (timer === null) return;
      arm(nextText, id);
    },
    cancel() {
      stop();
    },
    commitNow(overrideText, overrideId) {
      const nextText = (overrideText ?? text).trim();
      const nextId = overrideId ?? id;
      stop();
      if (nextText && nextId) onCommit(nextText, nextId);
    },
    isArmed() {
      return timer !== null;
    },
    armedText() {
      return text;
    },
  };
}

export function ComposedVoiceGenerationRoom() {
  const router = useRouter();
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [candidateCaption, setCandidateCaption] = useState("");
  const [typedDraft, setTypedDraft] = useState("");
  const [micOn, setMicOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finalConfig, setFinalConfig] = useState<ConfirmableConfig | null>(null);
  // A failed completion keeps its ready result here so the candidate can retry
  // the same idempotent save directly, even at the message cap.
  const [completionRetry, setCompletionRetry] = useState<AgentResult | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const {
    unlock: unlockAudio,
    playPcmStream,
    stop: stopStreamingAudio,
  } = useStreamingAudio();

  const mountedRef = useRef(false);
  const idRef = useRef<string | null>(null);
  const modeRef = useRef<Mode | null>(null);
  const messagesRef = useRef<ChatMessage[]>([]);
  const busyRef = useRef(false);
  const completedRef = useRef(false);
  const startedRef = useRef<Promise<string> | null>(null);
  const openingRef = useRef(false);
  const partialRef = useRef("");
  // A final utterance arriving while the LLM is thinking is queued, not lost.
  const pendingTurnsRef = useRef<string[]>([]);
  const teardownRef = useRef<(() => void) | null>(null);
  const playbackTokenRef = useRef(0);
  const audioUrlRef = useRef<string | null>(null);
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  const runTurnRef = useRef<(text: string) => Promise<boolean>>(async () => false);
  const quietRef = useRef<QuietCommitter | null>(null);
  const finalRevisionRef = useRef<FinalRevisionTracker | null>(null);
  const silenceRef = useRef<SilenceDetector | null>(null);
  // A turn can be committed by the quiet timer, the VAD or the decisive server
  // event; all three must agree on a single utterance. Drafts arriving after a
  // commit are ignored until the next speech onset.
  const acceptDraftsRef = useRef(true);
  const pendingRevisionRef = useRef<number | null>(null);
  const lastSpokenRef = useRef<{ key: string; at: number } | null>(null);
  // True only after the provider marks the current draft as final. The VAD
  // must never submit an interim transcript ("Let's get") as a whole answer.
  const draftFinalRef = useRef(false);
  // If the provider is slow to mark the transcript final, commit the stable
  // text after this grace instead of making the candidate mute the mic.
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const committer = createQuietCommitter((text, id) => {
      if (id !== idRef.current || completedRef.current || !mountedRef.current) return;
      partialRef.current = "";
      setCandidateCaption("");
      void runTurnRef.current(text);
    });
    quietRef.current = committer;
    finalRevisionRef.current = createFinalRevisionTracker();
    return () => {
      committer.cancel();
      quietRef.current = null;
      finalRevisionRef.current = null;
    };
  }, []);
  // Synchronous startup gate: a second click cannot open another capture while
  // bridge readiness or microphone permission is still pending. The epoch is
  // bumped on stop/unmount to invalidate an in-flight startup.
  const micStartingRef = useRef(false);
  const micStartupEpochRef = useRef(0);

  const stopMic = useCallback(() => {
    // Invalidate any startup between the first click and getUserMedia: when the
    // permission promise resolves its tracks must be stopped, not captured.
    micStartupEpochRef.current += 1;
    micStartingRef.current = false;
    quietRef.current?.cancel();
    finalRevisionRef.current?.reset();
    silenceRef.current?.stop();
    silenceRef.current = null;
    acceptDraftsRef.current = true;
    pendingRevisionRef.current = null;
    lastSpokenRef.current = null;
    draftFinalRef.current = false;
    clearFallback();
    teardownRef.current?.();
    teardownRef.current = null;
    setMicOn(false);
    setCandidateCaption("");
    partialRef.current = "";
  }, []);

  /** TTS is a per-turn enhancement: a failure never blocks the planning flow. */
  const speak = useCallback(async (id: string, text: string) => {
    const token = ++playbackTokenRef.current;
    stopStreamingAudio();
    const streamUrl = `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/tts/stream`;
    try {
      const response = await fetch(streamUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const contentType = response.headers.get("content-type") ?? "";
      if (response.ok && response.body && contentType.startsWith("audio/L16")) {
        setIsAgentSpeaking(true);
        await playPcmStream(response.body);
        if (mountedRef.current && token === playbackTokenRef.current) setIsAgentSpeaking(false);
        return;
      }

      // Non-Fish providers keep the unary blob wire. A failed stream request
      // (for example a provider without a live socket) also lands here.
      const fallback = response.ok
        ? response
        : await fetch(`/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/tts`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text }),
          });
      if (!fallback.ok) return;
      const blob = await fallback.blob();
      if (!mountedRef.current || token !== playbackTokenRef.current) return;
      // Stop the previous turn before replacing it: an old `onended` must not
      // later mark a newer utterance as finished.
      const previous = audioElementRef.current;
      if (previous) {
        previous.onended = null;
        previous.pause();
        audioElementRef.current = null;
      }
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioElementRef.current = audio;
      audio.onended = () => {
        if (audioElementRef.current !== audio) return;
        setIsAgentSpeaking(false);
        audioElementRef.current = null;
      };
      setIsAgentSpeaking(true);
      void audio.play().catch(() => {
        // A superseded turn's rejected play() must not clear the indicator
        // that a newer utterance just set (same guard as `onended`).
        if (audioElementRef.current !== audio) return;
        setIsAgentSpeaking(false);
        audioElementRef.current = null;
      });
    } catch {
      // The planner text remains visible; only the voice is lost.
    }
  }, [playPcmStream, stopStreamingAudio]);

  const complete = useCallback(async (id: string, result: AgentResult) => {
    if (completedRef.current || !result.ready || !result.config) return;
    completedRef.current = true;
    busyRef.current = true;
    setBusy(true);
    const response = await postJson<{ invitationPath: string }>(
      `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/complete`,
      { config: result.config, missingFields: result.missingFields },
    );
    busyRef.current = false;
    setBusy(false);
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Keep the ready result so the candidate can retry the exact same save.
      // No extra planner turn is issued (there may be no message budget left).
      completedRef.current = false;
      setCompletionRetry(result);
      setError(response.message);
      return;
    }
    setCompletionRetry(null);
    stopMic();
    setFinalConfig(result.config);
  }, [stopMic]);

  /** Resolves true only when the answer is in the conversation (or queued there). */
  const runTurn = useCallback(async (text: string): Promise<boolean> => {
    const id = idRef.current;
    if (!id || completedRef.current || !mountedRef.current) return false;
    // A replacement answer supersedes any pending quiet grace. Calls that came
    // FROM the timer already disarmed it in the committer before invoking us,
    // so this is a no-op there and cannot cause a double submission.
    clearPendingQuietGrace(quietRef.current);
    if (busyRef.current) {
      pendingTurnsRef.current.push(text);
      return true; // accepted for later delivery, not a failure to retry
    }
    const next: ChatMessage[] = [...messagesRef.current, { role: "candidate", content: text }];
    messagesRef.current = next;
    setMessages(next);
    setCandidateCaption("");
    partialRef.current = "";
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const response = await postJson<{ result: AgentResult }>(
      `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/turn`,
      { messages: next },
    );
    busyRef.current = false;
    setBusy(false);
    if (!mountedRef.current) return false;
    if (!response.ok) {
      // Roll back the submit so the candidate can retry the same answer. A
      // spoken answer that failed after the caption was cleared is restored
      // into the typed field so it is never lost to a transient provider error.
      messagesRef.current = messagesRef.current.slice(0, -1);
      setMessages(messagesRef.current);
      setError(
        response.code === "provider_failed" || response.code === "provider_invalid_output"
          ? "The interviewer could not respond. Your answer was kept — try again or edit it."
          : response.message,
      );
      setTypedDraft((current) => (current === "" ? text : current));
      const queued = pendingTurnsRef.current.shift();
      if (queued) queueMicrotask(() => void runTurnRef.current(queued));
      return false;
    }
    // The planner just answered the REVISED conversation: any ready result
    // saved before this turn is now stale. Clear it before handling the reply
    // (a failed turn above rolls the answer back and keeps the retry instead).
    // When the message cap is reached without a new ready result, no retry
    // remains — the candidate cannot save a config from an old conversation.
    setCompletionRetry(null);
    const result = response.data.result;
    const withReply: ChatMessage[] = [...messagesRef.current, { role: "agent", content: result.reply }];
    messagesRef.current = withReply;
    setMessages(withReply);
    void speak(id, result.reply);
    if (result.ready && result.config) {
      void complete(id, result);
      return true;
    }
    const queued = pendingTurnsRef.current.shift();
    if (queued) queueMicrotask(() => void runTurnRef.current(queued));
    return true;
  }, [complete, speak]);

  // Keep the latest turn callback for async/EventSource paths without touching
  // a ref during render.
  useEffect(() => {
    runTurnRef.current = runTurn;
  }, [runTurn]);

  // Browser back/forward can restore a finished planner from bfcache with its
  // confirmation state intact. A reload creates a new generation instead of
  // trapping the candidate on the previous one.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  useEffect(() => {
    let active = true;
    mountedRef.current = true;
    async function boot() {
      try {
        // Strict Mode replays setup; one in-flight start is shared by both
        // setups so a remount cannot create two generation records.
        if (!startedRef.current) {
          startedRef.current = fetch("/api/v1/interviews/composed-generation", {
            method: "POST",
          }).then(async (response) => {
            const body = (await response.json().catch(() => null)) as (ApiError & { id?: string }) | null;
            if (!response.ok || !body?.id) {
              throw new Error(body?.error?.message ?? "Interview generation could not start.");
            }
            return body.id;
          });
        }
        const id = await startedRef.current;
        if (!active) return;
        idRef.current = id;
        setGenerationId(id);

        const configResponse = await fetch(
          `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/config`,
          { cache: "no-store" },
        );
        if (!active) return;
        if (configResponse.ok) {
          const config = (await configResponse.json().catch(() => null)) as { mode?: string } | null;
          if (config?.mode === "stream" || config?.mode === "batch") {
            modeRef.current = config.mode;
            setMode(config.mode);
          }
        } else {
          const body = (await configResponse.json().catch(() => null)) as ApiError | null;
          // Custom mode requires ASR: ask for setup instead of presenting voice
          // as an optional extra. The inline typed answer remains available.
          setError(body?.error?.message ?? ASR_SETUP_REQUIRED);
        }
        if (!active || openingRef.current) return;
        openingRef.current = true;
        await runTurnRef.current(OPENING);
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "Interview generation could not start.");
      }
    }
    void boot();
    return () => {
      active = false;
      mountedRef.current = false;
      micStartupEpochRef.current += 1;
      micStartingRef.current = false;
      quietRef.current?.cancel();
      clearFallback();
      teardownRef.current?.();
      teardownRef.current = null;
      const audio = audioElementRef.current;
      if (audio) {
        audio.onended = null;
        audio.pause();
        audioElementRef.current = null;
      }
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
    };
  }, []);

  async function startMic() {
    const id = idRef.current;
    const currentMode = modeRef.current;
    if (!id || !currentMode || micOn || busyRef.current || micStartingRef.current) return;
    // Lock before the first await: a second click while readiness/permission is
    // pending must never open a second capture.
    micStartingRef.current = true;
    const epoch = micStartupEpochRef.current;
    const isStale = () => epoch !== micStartupEpochRef.current || !mountedRef.current;
    setError(null);
    try {
      // Ask for the microphone on the tap itself. Mobile Safari treats the
      // user gesture as transient: awaiting the SSE handshake first can make
      // it suppress the permission prompt entirely.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (isStale()) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      // Preliminary teardown releases the microphone even if the bridge
      // handshake fails before the full teardown is installed.
      teardownRef.current = () => stream.getTracks().forEach((track) => track.stop());

      if (currentMode === "stream") {
        const es = new EventSource(
          `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream`,
        );
        // A preliminary teardown covers a failure between opening the bridge
        // and acquiring the microphone; it is replaced once audio is flowing.
        teardownRef.current = () => {
          es.onmessage = null;
          es.onerror = null;
          es.close();
        };
        let streamId: string | null = null;
        let relayStop: (() => void) | null = null;
        let pcmChain: Promise<unknown> = Promise.resolve();
        let settled = false;
        const ready = await new Promise<boolean>((resolve) => {
          const fail = (message: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            quietRef.current?.cancel();
            finalRevisionRef.current?.reset();
            es.close();
            if (teardownRef.current) {
              teardownRef.current = null;
            }
            setError(message);
            resolve(false);
          };
          const timer = setTimeout(() => fail("Live transcription did not start. Try again."), 12000);
          // A draft after a non-decisive boundary may carry only the newest
          // segment, so append it to the armed text instead of losing it.
          const applyDraft = (text: string, finalized: boolean) => {
            // A provider can emit a late transcript after the client already
            // committed the utterance. Ignore it until the next speech onset,
            // otherwise the VAD/mic-off path submits the same answer again.
            if (!acceptDraftsRef.current) return;
            const armed = quietRef.current?.isArmed() ?? false;
            const nextText = nextDraftText(
              text,
              armed ? (quietRef.current?.armedText() ?? "") : null,
            );
            if (finalized || nextText !== partialRef.current) clearFallback();
            partialRef.current = nextText;
            draftFinalRef.current = finalized;
            setCandidateCaption(nextText);
            if (armed) {
              quietRef.current?.refresh(nextText);
            } else if (finalized && pendingRevisionRef.current !== null) {
              // A provider boundary arrived before the transcript was final.
              // Now that it is final, arm the fallback grace.
              quietRef.current?.arm(nextText, idRef.current ?? "");
            }
          };
          es.onmessage = (event) => {
            const data = JSON.parse(event.data) as {
              type: string;
              streamId?: string;
              text?: string;
              message?: string;
              decisive?: boolean;
              revision?: number;
            };
            if (data.type === "ready" && data.streamId) {
              streamId = data.streamId;
              // A fresh server stream starts its revisions at zero again.
              finalRevisionRef.current?.reset();
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(true);
              }
            } else if (data.type === "partial" && data.text) {
              applyDraft(data.text, false);
            } else if (data.type === "transcript" && data.text) {
              applyDraft(data.text, true);
            } else if (data.type === "final") {
              clearFallback();
              const revision = data.revision ?? -1;
              if (data.decisive === true) {
                // Commit only for the utterance this decision evaluated, and
                // never twice for the same revision (stale/duplicate replies).
                const tracker = finalRevisionRef.current;
                if (!tracker || !tracker.canCommit(revision)) return;
                tracker.markSubmitted(revision);
                submitSpoken(partialRef.current, true);
              } else {
                // Provider boundary only. Record the revision whose grace is
                // now armed; a later decisive reply must match it to commit.
                finalRevisionRef.current?.observe(revision);
                pendingRevisionRef.current = revision;
                const spoken = partialRef.current.trim();
                if (spoken && draftFinalRef.current) {
                  quietRef.current?.arm(spoken, idRef.current ?? "");
                }
              }
            } else if (data.type === "error") {
              quietRef.current?.cancel();
              finalRevisionRef.current?.reset();
              if (!settled) fail(data.message ?? "Live transcription failed.");
              else setError(data.message ?? "Live transcription failed.");
            }
          };
          es.onerror = () => fail("Live transcription connection failed. Check your connection.");
        });
        if (!ready || isStale()) {
          teardownRef.current?.();
          teardownRef.current = null;
          return;
        }
        relayStop = startPcmRelay(stream, (base64) => {
          const activeId = streamId;
          if (!activeId) return;
          pcmChain = pcmChain.then(() =>
            fetch(
              `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream?streamId=${encodeURIComponent(activeId)}`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ streamId: activeId, audioBase64: base64 }),
              },
            ).catch(() => undefined),
          ).catch(() => undefined);
        });
        teardownRef.current = () => {
          es.onmessage = null;
          es.onerror = null;
          es.close();
          relayStop?.();
          silenceRef.current?.stop();
          silenceRef.current = null;
          const activeId = streamId;
          void pcmChain.then(() => {
            if (activeId) {
              void fetch(
                `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/stream?streamId=${encodeURIComponent(activeId)}`,
                { method: "DELETE" },
              ).catch(() => undefined);
            }
          });
          stream.getTracks().forEach((track) => track.stop());
        };
        silenceRef.current = startSilenceDetector(stream, {
          onSilence: commitSpoken,
          onSpeechStart: () => {
            acceptDraftsRef.current = true;
            draftFinalRef.current = false;
          },
        });
        setMicOn(true);
        return;
      }

      // Batch ASR: every finished window becomes one final candidate turn.
      const recorder = new MediaRecorder(stream);
      let pending: Blob[] = [];
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      // Transcription is not awaited in `onstop`, so two windows can finish
      // out of recording order. Buffer by sequence and deliver in capture
      // order without ever blocking the recorder.
      let lastWindowSequence = 0;
      let nextWindowToDeliver = 1;
      const windowResults = new Map<number, string>();
      const deliverReadyWindows = () => {
        while (windowResults.has(nextWindowToDeliver)) {
          const text = windowResults.get(nextWindowToDeliver)!;
          windowResults.delete(nextWindowToDeliver);
          nextWindowToDeliver += 1;
          if (text) void runTurnRef.current(text);
        }
      };
      const submitWindow = async () => {
        if (pending.length === 0) return;
        const sequence = ++lastWindowSequence;
        const blob = new Blob(pending, { type: recorder.mimeType || "audio/webm" });
        pending = [];
        let text = "";
        try {
          const mimeType = (blob.type || "audio/webm").split(";")[0]!;
          const response = await postJson<{ text: string }>(
            `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/asr/batch`,
            { audioBase64: toBase64(await blob.arrayBuffer()), mimeType },
          );
          if (!response.ok) {
            setError(response.message);
            return;
          }
          text = response.data.text ?? "";
        } catch {
          setError("The speech provider could not transcribe that recording.");
        } finally {
          // A failed window is an empty slot: later windows still flow.
          windowResults.set(sequence, text);
          deliverReadyWindows();
        }
      };
      const schedule = () => {
        // Hard ceiling only; the silence detector closes the window at a normal
        // turn boundary (~1 s after speech), so a long monologue still flushes.
        timer = setTimeout(() => {
          timer = null;
          if (recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              /* already stopped by teardown */
            }
          }
        }, 12_000);
      };
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) pending.push(event.data);
      };
      recorder.onstop = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        silenceRef.current?.stop();
        silenceRef.current = null;
        void submitWindow();
        if (stopped) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        try {
          recorder.start();
          silenceRef.current = startSilenceDetector(stream, {
            onSilence: () => {
              if (recorder.state === "recording") {
                try {
                  recorder.stop();
                } catch {
                  /* already stopped by teardown */
                }
              }
            },
          });
          schedule();
        } catch {
          setError("Microphone capture stopped unexpectedly.");
        }
      };
      teardownRef.current = () => {
        stopped = true;
        silenceRef.current?.stop();
        silenceRef.current = null;
        if (timer) clearTimeout(timer);
        if (recorder.state !== "inactive") {
          try {
            recorder.stop();
          } catch {
            /* already stopped */
          }
        } else {
          stream.getTracks().forEach((track) => track.stop());
        }
      };
      recorder.start();
      silenceRef.current = startSilenceDetector(stream, {
        onSilence: () => {
          if (recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              /* already stopped by teardown */
            }
          }
        },
      });
      schedule();
      setMicOn(true);
    } catch {
      if (isStale()) return;
      teardownRef.current?.();
      teardownRef.current = null;
      setError("Microphone access was denied. Type your answer below instead.");
    } finally {
      if (epoch === micStartupEpochRef.current) micStartingRef.current = false;
    }
  }

  /**
   * The single spoken-answer commit path. The quiet timer, the VAD and a
   * decisive server event all funnel through here so one utterance can never
   * be submitted twice; a late provider draft is ignored until speech resumes.
   */
  function clearFallback() {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }

  function submitSpoken(raw: string, allowPartial = false): boolean {
    const id = idRef.current;
    const text = raw.trim();
    if (!id || completedRef.current || !text) return false;
    // Two guards against the same utterance being committed by a different
    // path: the VAD/quiet timer may only submit provider-final text, and an
    // identical answer is not submitted again within the same reply window.
    if (!allowPartial && !draftFinalRef.current) return false;
    const now = Date.now();
    const key = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const last = lastSpokenRef.current;
    if (last && last.key === key && now - last.at < 10_000) {
      partialRef.current = "";
      setCandidateCaption("");
      clearFallback();
      return true;
    }
    lastSpokenRef.current = { key, at: now };
    draftFinalRef.current = false;
    const pendingRevision = pendingRevisionRef.current;
    if (pendingRevision !== null) {
      // A quiet/VAD commit can beat the server's decisive reply. Marking this
      // revision submitted prevents the later decisive event from committing
      // the same utterance again.
      finalRevisionRef.current?.markSubmitted(pendingRevision);
      pendingRevisionRef.current = null;
    }
    acceptDraftsRef.current = false;
    partialRef.current = "";
    setCandidateCaption("");
    clearFallback();
    quietRef.current?.commitNow(text, id);
    return true;
  }

  /**
   * VAD/quiet commit. If the provider has not finalized the transcript yet,
   * wait briefly for stable text and commit it rather than requiring the
   * candidate to mute the microphone.
   */
  function commitSpoken(): boolean {
    const text = quietRef.current?.armedText() || partialRef.current;
    const committed = submitSpoken(text);
    if (committed) return true;
    const stable = partialRef.current.trim();
    if (!stable) return false;
    clearFallback();
    fallbackTimerRef.current = setTimeout(() => {
      fallbackTimerRef.current = null;
      if (partialRef.current.trim() === stable) submitSpoken(stable, true);
    }, 1500);
    return false;
  }

  function toggleMic() {
    unlockAudio();
    if (micOn) {
      // Muting only stops capture; the VAD/quiet timer owns turn submission.
      stopMic();
      return;
    }
    void startMic();
  }

  /** A typed answer takes the same idempotent completion path as a spoken one. */
  function submitTyped(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = typedDraft.trim();
    if (!text || busy || !generationId || finalConfig) return;
    unlockAudio();
    setTypedDraft("");
    // The clear is display-only: a failed turn rolls its answer back, so keep
    // that text unless the candidate typed something newer in the meantime.
    void runTurn(text).then((accepted) => {
      if (accepted || !mountedRef.current) return;
      setTypedDraft((current) => (current === "" ? text : current));
    });
  }

  function leave() {
    stopMic();
    router.push("/dashboard");
  }

  /**
   * A confirmed/finished generation is client state. Returning via browser
   * back/forward can restore that state from bfcache and leave the planner
   * showing the previous confirmation forever; reloading starts a fresh
   * server-created generation.
   */
  function startOver() {
    stopMic();
    window.location.reload();
  }

  async function confirm(config: ConfirmableConfig) {
    const id = idRef.current;
    if (!id) return;
    const response = await postJson<{ invitationPath: string; sessionId: string }>(
      `/api/v1/interviews/generation/${encodeURIComponent(id)}/confirm`,
      config,
    );
    if (!response.ok) throw new Error(response.message);
    router.push(`/dashboard/interview/${response.data.sessionId}/ready`);
  }

  // Rolling two-line transcript: the live interim draft is active while the
  // candidate speaks; once the planner replies its line becomes the last one.
  const conversationLines: TranscriptLine[] = messages.map((message) => ({
    speaker: message.role === "agent" ? "Interviewer" : "You",
    text: message.content,
  }));
  const liveDraft = candidateCaption.trim();
  if (liveDraft && !busy) conversationLines.push({ speaker: "You", text: liveDraft });
  const transcriptLines = conversationLines.slice(-2);

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">Interview generation</h1>
          <p className="mt-1 text-xs text-ink-muted">
            {finalConfig
              ? "Your interview is ready to review."
              : mode === "stream"
                ? "Your AI interviewer is speaking."
                : mode === "batch"
                  ? "Listening through your microphone."
                  : "Connecting your AI interviewer…"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setTranscriptOpen(true)} className="btn-ghost">
            <MessageSquare className="h-4 w-4" aria-hidden /> View live transcription
          </button>
          <button
            type="button"
            onClick={leave}
            className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white">
            <PhoneOff className="h-4 w-4" aria-hidden /> Leave
          </button>
        </div>
      </section>

      {finalConfig ? (
        <GenerationConfirmation
          config={finalConfig}
          onConfirm={confirm}
          onStartOver={startOver}
        />
      ) : (
        <>
          <VoiceRoomPanels
            isAgentSpeaking={isAgentSpeaking}
            isUserSpeaking={Boolean(candidateCaption)}
            muted={!micOn}
            transcriptLines={transcriptLines}
            onToggleMute={toggleMic}
            showMicControl={false}
            agentTitle="AI Interviewer"
            agentState={isAgentSpeaking ? "Speaking" : busy ? "Thinking" : "Listening"}
          />
          <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-2">
            <button
              type="button"
              onClick={toggleMic}
              aria-label={micOn ? "Turn off microphone" : "Turn on microphone"}
              aria-pressed={micOn}
              disabled={!micOn && (mode === null || busy || !generationId)}
              className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 ${
                micOn
                  ? "border-emerald-400/60 bg-emerald-400/15 text-emerald-300"
                  : "border-line bg-raised text-ink-soft hover:border-ink-muted"
              }`}>
              {micOn ? <Mic className="h-4 w-4" aria-hidden /> : <MicOff className="h-4 w-4" aria-hidden />}
            </button>
            <form onSubmit={submitTyped} className="flex min-w-0 flex-1 items-center gap-2">
              <input
                value={typedDraft}
                onChange={(event) => setTypedDraft(event.target.value)}
                maxLength={5000}
                aria-label="Type your answer to the AI interviewer"
                placeholder="Or type your answer…"
                className="h-11 min-w-0 flex-1 rounded-full border border-line bg-raised px-5 text-sm text-ink outline-none placeholder:text-ink-muted focus:border-emerald-400/70"
              />
              <button
                type="submit"
                disabled={!typedDraft.trim() || busy || !generationId || Boolean(finalConfig)}
                className="inline-flex h-11 shrink-0 items-center gap-2 rounded-full border border-line px-5 text-sm text-ink-soft disabled:cursor-not-allowed disabled:opacity-60">
                <Send className="h-4 w-4" aria-hidden /> Send
              </button>
            </form>
          </div>
        </>
      )}
      {error ? (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      ) : null}
      {completionRetry && !finalConfig ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            const id = idRef.current;
            if (!id || !completionRetry) return;
            // Retry the same idempotent save with the same generation and
            // config, without spending another planner turn.
            void complete(id, completionRetry);
          }}
          className="inline-flex h-10 items-center justify-center rounded-full border border-line px-5 text-sm text-ink-soft hover:bg-surface disabled:cursor-not-allowed disabled:opacity-60">
          Retry finishing setup
        </button>
      ) : null}
      {transcriptOpen ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60" role="dialog" aria-modal="true" aria-labelledby="live-transcript-heading">
          <button type="button" aria-label="Close live transcription" onClick={() => setTranscriptOpen(false)} className="absolute inset-0 cursor-default" />
          <aside className="relative z-10 flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto border-l border-line bg-surface p-5">
            <div className="flex items-center justify-between">
              <h2 id="live-transcript-heading" className="font-display text-lg font-semibold text-ink">Live transcription</h2>
              <button type="button" onClick={() => setTranscriptOpen(false)} className="btn-ghost" aria-label="Close live transcription">
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            {conversationLines.length === 0 ? (
              <p className="text-sm text-ink-muted">The conversation will appear here as it happens.</p>
            ) : (
              <div className="flex flex-col gap-2">
                {conversationLines.map((line, index) => (
                  <div
                    key={`${line.speaker}-${index}`}
                    className={`max-w-[90%] rounded-2xl px-4 py-2 text-sm ${
                      line.speaker === "You" ? "self-end bg-emerald-400/15 text-ink" : "self-start bg-raised text-ink-soft"
                    }`}>
                    <span className="mb-0.5 block text-[10px] uppercase tracking-wide text-ink-muted">{line.speaker}</span>
                    {line.text}
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>
      ) : null}
    </div>
  );
}
