"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, PhoneOff } from "lucide-react";
import {
  GenerationConfirmation,
  type ConfirmableConfig,
} from "@/components/interview/GenerationConfirmation";
import { VoiceRoomPanels } from "@/components/interview/VoiceRoomPanels";
import type { AgentConfig } from "@/lib/interview/agent";

/**
 * Composed-mode voice planner (ADR-006 Option B, owner decision 2026-11-30).
 * It uses ONLY the caller's custom-mode providers: ASR for candidate speech,
 * the LLM for planner turns and TTS for planner speech. No LiveKit room, token
 * or realtime provider is involved.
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

const MAX_MESSAGES = 12;
const OPENING = "Let's start planning my interview.";
const PRIMARY_PILL =
  "inline-flex h-11 cursor-pointer items-center gap-2 rounded-full bg-emerald-400 px-6 text-sm font-semibold text-emerald-950 outline-none transition-all hover:bg-emerald-300 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-60";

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

export function ComposedVoiceGenerationRoom() {
  const router = useRouter();
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [agentCaption, setAgentCaption] = useState("");
  const [candidateCaption, setCandidateCaption] = useState("");
  const [micOn, setMicOn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [isAgentSpeaking, setIsAgentSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finalConfig, setFinalConfig] = useState<ConfirmableConfig | null>(null);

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
  const runTurnRef = useRef<(text: string) => Promise<void>>(async () => undefined);

  const stopMic = useCallback(() => {
    teardownRef.current?.();
    teardownRef.current = null;
    setMicOn(false);
    setCandidateCaption("");
    partialRef.current = "";
  }, []);

  /** TTS is a per-turn enhancement: a failure never blocks the planning flow. */
  const speak = useCallback(async (id: string, text: string) => {
    const token = ++playbackTokenRef.current;
    try {
      const response = await fetch(`/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!response.ok) return;
      const blob = await response.blob();
      if (!mountedRef.current || token !== playbackTokenRef.current) return;
      if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audio.onended = () => setIsAgentSpeaking(false);
      setIsAgentSpeaking(true);
      void audio.play().catch(() => setIsAgentSpeaking(false));
    } catch {
      // The planner text remains visible; only the voice is lost.
    }
  }, []);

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
      // Allow an explicit retry of the same idempotent completion.
      completedRef.current = false;
      setError(response.message);
      const queued = pendingTurnsRef.current.shift();
      if (queued) queueMicrotask(() => void runTurnRef.current(queued));
      return;
    }
    stopMic();
    setFinalConfig(result.config);
  }, [stopMic]);

  const runTurn = useCallback(async (text: string) => {
    const id = idRef.current;
    if (!id || completedRef.current || !mountedRef.current) return;
    if (busyRef.current) {
      pendingTurnsRef.current.push(text);
      return;
    }
    const next: ChatMessage[] = [...messagesRef.current, { role: "candidate", content: text }];
    if (next.length > MAX_MESSAGES) {
      setError("This planning conversation has reached its limit — start a new one to continue.");
      return;
    }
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
    if (!mountedRef.current) return;
    if (!response.ok) {
      // Roll back the submit so the candidate can retry the same answer.
      messagesRef.current = messagesRef.current.slice(0, -1);
      setMessages(messagesRef.current);
      setError(response.message);
      const queued = pendingTurnsRef.current.shift();
      if (queued) queueMicrotask(() => void runTurnRef.current(queued));
      return;
    }
    const result = response.data.result;
    const withReply: ChatMessage[] = [...messagesRef.current, { role: "agent", content: result.reply }];
    messagesRef.current = withReply;
    setMessages(withReply);
    setAgentCaption(result.reply);
    void speak(id, result.reply);
    if (result.ready && result.config) {
      void complete(id, result);
      return;
    }
    const queued = pendingTurnsRef.current.shift();
    if (queued) queueMicrotask(() => void runTurnRef.current(queued));
  }, [complete, speak]);

  // Keep the latest turn callback for async/EventSource paths without touching
  // a ref during render.
  useEffect(() => {
    runTurnRef.current = runTurn;
  }, [runTurn]);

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
              throw new Error(body?.error?.message ?? "The voice planner could not start.");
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
          // The planner can still speak; the candidate can switch to the typed
          // planner if no speech provider is configured at all.
          setError(
            body?.error?.message ??
              "Voice input is unavailable. Use the typed planner instead.",
          );
        }
        if (!active || openingRef.current) return;
        openingRef.current = true;
        await runTurnRef.current(OPENING);
      } catch (cause) {
        if (!active) return;
        setError(cause instanceof Error ? cause.message : "The voice planner could not start.");
      }
    }
    void boot();
    return () => {
      active = false;
      mountedRef.current = false;
      teardownRef.current?.();
      teardownRef.current = null;
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
    };
  }, []);

  async function startMic() {
    const id = idRef.current;
    const currentMode = modeRef.current;
    if (!id || !currentMode || micOn || busyRef.current) return;
    setError(null);
    try {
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
            es.close();
            if (teardownRef.current) {
              teardownRef.current = null;
            }
            setError(message);
            resolve(false);
          };
          const timer = setTimeout(() => fail("Live transcription did not start. Try again."), 12000);
          es.onmessage = (event) => {
            const data = JSON.parse(event.data) as {
              type: string;
              streamId?: string;
              text?: string;
              message?: string;
            };
            if (data.type === "ready" && data.streamId) {
              streamId = data.streamId;
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(true);
              }
            } else if (data.type === "transcript" && data.text) {
              partialRef.current += data.text;
              setCandidateCaption(partialRef.current);
            } else if (data.type === "final") {
              const spoken = partialRef.current.trim();
              partialRef.current = "";
              setCandidateCaption("");
              if (spoken) void runTurnRef.current(spoken);
            } else if (data.type === "error") {
              if (!settled) fail(data.message ?? "Live transcription failed.");
              else setError(data.message ?? "Live transcription failed.");
            }
          };
          es.onerror = () => fail("Live transcription connection failed. Check your connection.");
        });
        if (!ready) return;
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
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
        setMicOn(true);
        return;
      }

      // Batch ASR: every finished window becomes one final candidate turn.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      let pending: Blob[] = [];
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const submitWindow = async () => {
        if (pending.length === 0) return;
        const blob = new Blob(pending, { type: recorder.mimeType || "audio/webm" });
        pending = [];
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
          if (response.data.text) void runTurnRef.current(response.data.text);
        } catch {
          setError("The speech provider could not transcribe that recording.");
        }
      };
      const schedule = () => {
        timer = setTimeout(() => {
          timer = null;
          if (recorder.state === "recording") {
            try {
              recorder.stop();
            } catch {
              /* already stopped by teardown */
            }
          }
        }, 4000);
      };
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) pending.push(event.data);
      };
      recorder.onstop = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void submitWindow();
        if (stopped) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        try {
          recorder.start();
          schedule();
        } catch {
          setError("Microphone capture stopped unexpectedly.");
        }
      };
      teardownRef.current = () => {
        stopped = true;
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
      schedule();
      setMicOn(true);
    } catch {
      teardownRef.current?.();
      teardownRef.current = null;
      setError("Microphone access was denied. Use the typed planner instead.");
    }
  }

  function toggleMic() {
    if (micOn) stopMic();
    else void startMic();
  }

  function leave() {
    stopMic();
    router.push("/dashboard");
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

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">Composed voice planning</h1>
          <p className="mt-1 text-xs text-ink-muted">
            {finalConfig
              ? "Your interview is ready to review."
              : mode === "stream"
                ? "Speaking with your configured speech providers."
                : mode === "batch"
                  ? "Voice input uploads short recordings for transcription."
                  : "Connecting to your configured providers…"}
          </p>
        </div>
        <button
          type="button"
          onClick={leave}
          className="inline-flex h-10 items-center gap-2 rounded-full bg-red-500 px-5 text-sm font-semibold text-white">
          <PhoneOff className="h-4 w-4" aria-hidden /> Leave planning
        </button>
      </section>

      {finalConfig ? (
        <GenerationConfirmation config={finalConfig} onConfirm={confirm} />
      ) : (
        <>
          <VoiceRoomPanels
            isAgentSpeaking={isAgentSpeaking}
            isUserSpeaking={Boolean(candidateCaption)}
            muted={!micOn}
            agentCaption={agentCaption || "The planner will speak shortly."}
            candidateCaption={candidateCaption}
            onToggleMute={toggleMic}
            agentTitle="Composed planner"
            agentState={isAgentSpeaking ? "Speaking" : busy ? "Thinking" : "Listening"}
            userState={
              mode === "stream"
                ? micOn
                  ? "Microphone streaming live"
                  : "Turn on the microphone to answer"
                : mode === "batch"
                  ? micOn
                    ? "Recording answer windows"
                    : "Turn on the microphone to answer"
                  : "Voice input unavailable"
            }
          />
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => void startMic()}
              disabled={micOn || mode === null || busy || !generationId}
              className={PRIMARY_PILL}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              {micOn ? "Microphone on" : "Turn on microphone"}
            </button>
            <Link
              href="/dashboard/interview/agent"
              className="text-sm text-ink-soft underline decoration-line underline-offset-4">
              Use typed mode instead
            </Link>
          </div>
          <section
            aria-label="Planning conversation"
            className="flex max-h-64 flex-col gap-2 overflow-y-auto rounded-2xl border border-line bg-surface p-4 text-sm">
            {messages.length === 0 ? (
              <p className="text-ink-muted">Starting the planner…</p>
            ) : (
              messages.map((message, index) => (
                <p
                  key={`${message.role}-${index}`}
                  className={message.role === "agent" ? "text-ink-soft" : "text-ink"}>
                  <span className="mr-1 font-semibold text-ink-muted">
                    {message.role === "agent" ? "Planner:" : "You:"}
                  </span>
                  {message.content}
                </p>
              ))
            )}
          </section>
        </>
      )}
      {error ? (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
