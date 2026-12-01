"use client";

import { Mic, MicOff } from "lucide-react";

/** One spoken line in the rolling transcript. The last entry is active. */
export interface TranscriptLine {
  speaker: string;
  text: string;
}

/** Shared two-panel voice layout for planning and live interview rooms. */
export function VoiceRoomPanels({
  isAgentSpeaking,
  isUserSpeaking,
  muted,
  caption,
  agentCaption,
  candidateCaption,
  transcriptLines,
  onToggleMute,
  showMicControl = true,
  agentTitle = "AI Interviewer",
  agentState,
  userState,
}: {
  isAgentSpeaking: boolean;
  isUserSpeaking: boolean;
  muted: boolean;
  /** Legacy single-line caption (used by the planning room). */
  caption?: string;
  /** Per-speaker live captions (used by the live interview room). */
  agentCaption?: string;
  candidateCaption?: string;
  /** Only the two latest lines are rendered; the last one is active. */
  transcriptLines?: readonly TranscriptLine[];
  onToggleMute: () => void;
  /** Hide the in-panel mic button when the parent renders a bottom control bar. */
  showMicControl?: boolean;
  agentTitle?: string;
  agentState?: string;
  userState?: string;
}) {
  const perSpeaker = agentCaption !== undefined || candidateCaption !== undefined;
  // Enforce the documented contract here, not only at the call sites: even if
  // a caller supplies a longer history, only the two latest lines render.
  const visibleLines = transcriptLines?.slice(-2);
  const speakingRing = "absolute inset-0 animate-ping rounded-full border-2 border-emerald-400/70";
  const baseAvatar =
    "relative flex h-20 w-20 items-center justify-center rounded-full border text-2xl font-bold transition-colors";

  return (
    <>
      <div className="grid min-h-0 flex-1 gap-4 lg:grid-cols-2">
        <section aria-label="AI interviewer" className="flex min-h-[18rem] flex-col items-center justify-center rounded-3xl border border-line bg-surface p-8 text-center">
          <span className="relative flex h-20 w-20 items-center justify-center">
            {isAgentSpeaking ? <span aria-hidden className={speakingRing} /> : null}
            <span aria-hidden className={`${baseAvatar} ${isAgentSpeaking ? "border-emerald-400 bg-emerald-400/15 text-emerald-300" : "border-line bg-raised text-ink-soft"}`}>
              AI
            </span>
          </span>
          <h2 className="mt-4 text-sm font-semibold text-ink">{agentTitle}</h2>
          <p className="mt-1 text-xs text-ink-muted" role="status" aria-live="polite">
            {agentState ?? (isAgentSpeaking ? "Speaking" : "Listening")}
          </p>
        </section>

        <section aria-label="You" className="flex min-h-[18rem] flex-col items-center justify-center rounded-3xl border border-line bg-surface p-8 text-center">
          <span className="relative flex h-20 w-20 items-center justify-center">
            {isUserSpeaking && !muted ? <span aria-hidden className={speakingRing} /> : null}
            <span aria-hidden className={`${baseAvatar} ${isUserSpeaking && !muted ? "border-emerald-400 bg-emerald-400/15 text-emerald-300" : "border-line bg-raised text-ink-soft"}`}>
              Y
            </span>
          </span>
          <h2 className="mt-4 text-sm font-semibold text-ink">You</h2>
          <p className="mt-1 text-xs text-ink-muted" role="status" aria-live="polite">
            {userState ?? (muted ? "Microphone muted" : isUserSpeaking ? "Speaking" : "Microphone ready")}
          </p>
          {showMicControl ? (
            <button
              type="button"
              onClick={onToggleMute}
              aria-label="Microphone"
              aria-pressed={muted}
              className="mt-4 inline-flex h-10 items-center gap-2 rounded-full border border-line px-4 text-sm text-ink-soft outline-none transition-colors hover:border-ink-muted focus-visible:ring-2 focus-visible:ring-emerald-400">
              {muted ? <MicOff className="h-4 w-4" aria-hidden /> : <Mic className="h-4 w-4" aria-hidden />}
              {muted ? "Unmute" : "Mute"}
            </button>
          ) : null}
        </section>
      </div>

      <div className="rounded-2xl border border-line bg-surface px-5 py-4 text-center text-sm text-ink-soft" aria-live="polite">
        {visibleLines ? (
          <div className="flex flex-col gap-1 text-left">
            {visibleLines.length === 0 ? (
              <p className="text-ink-muted">The AI interviewer is starting…</p>
            ) : (
              visibleLines.map((line, index) => {
                const active = index === visibleLines.length - 1;
                return (
                  <p
                    key={`${line.speaker}-${index}`}
                    className={active ? "text-ink" : "text-ink-muted opacity-60"}
                    aria-current={active ? "true" : undefined}>
                    <span className="mr-1 font-semibold">{line.speaker}:</span>
                    {line.text}
                  </p>
                );
              })
            )}
          </div>
        ) : perSpeaker ? (
          <div className="flex flex-col gap-1 text-left">
            <p>
              <span className="mr-1 font-semibold text-ink">AI interviewer:</span>
              {agentCaption || "The interviewer will speak shortly."}
            </p>
            {candidateCaption ? (
              <p><span className="mr-1 font-semibold text-ink">You:</span>{candidateCaption}</p>
            ) : null}
          </div>
        ) : (
          caption
        )}
      </div>
    </>
  );
}
