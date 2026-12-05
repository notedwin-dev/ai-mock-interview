"use client";

import { useRef, type ReactNode, type RefObject } from "react";
import { Loader2, MessageSquare, Send, X } from "lucide-react";
import { MicButton } from "@/components/interview/MicButton";
import { VoiceRoomPanels, type TranscriptLine } from "@/components/interview/VoiceRoomPanels";
import { useOverlayFocusTrap } from "@/components/interview/use-overlay-focus-trap";

/** The typed-answer fallback rendered in the bottom control bar. */
export interface VoiceRoomShellTypedInput {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  maxLength: number;
  ariaLabel: string;
  placeholder?: string;
  /** Disable the input while a turn is being generated. */
  inputDisabled?: boolean;
  /** Disable the submit button without disabling the input. */
  submitDisabled?: boolean;
  /** Show the spinner in the submit button instead of the send icon. */
  submitPending?: boolean;
  /** `outline` is the planner bar; `primary` is the interview answer bar. */
  submitVariant?: "outline" | "primary";
  submitLabel?: string;
}

/** The independently openable live-transcription overlay. */
export interface VoiceRoomShellOverlay {
  open: boolean;
  onToggle: () => void;
  headingId: string;
  title?: string;
  ariaLabel?: string;
  emptyMessage?: string;
  children?: ReactNode;
}

/** The terminal state shown by the room. */
export interface VoiceRoomShellEnded {
  message: string;
  /**
   * `inline` keeps the panels visible and replaces the answer bar (composed
   * interview). `replace` shows only the ended notice (realtime interview).
   */
  variant: "inline" | "replace";
}

export interface VoiceRoomShellProps {
  title: string;
  subtitle: ReactNode;
  /** Room-specific header controls (Leave, Join, End, Repeat, …). */
  headerActions?: ReactNode;
  agentTitle?: string;
  agentState?: string;
  isAgentSpeaking: boolean;
  isUserSpeaking: boolean;
  muted: boolean;
  /** Legacy single-line caption (planning rooms). */
  caption?: string;
  /** Per-speaker captions (realtime interview). */
  agentCaption?: string;
  candidateCaption?: string;
  /** Only the two latest lines render; the last one is active. */
  transcriptLines?: readonly TranscriptLine[];
  onToggleMute: () => void;
  micActive: boolean;
  micDisabled?: boolean;
  /** A mic start is awaiting permission or a provider/bridge handshake. */
  micStarting?: boolean;
  /** Omit for mic-only control bars (realtime interview). */
  typed?: VoiceRoomShellTypedInput;
  /** Extra control rendered after the typed form (e.g. Repeat). */
  controlsExtra?: ReactNode;
  /** Rendered below the control bar (e.g. End interview). */
  footerBelow?: ReactNode;
  /** Notices and retry controls rendered under the room. */
  notices?: ReactNode;
  error?: string | null;
  /** Rendered after the error, e.g. a completion retry button. */
  extraAfterError?: ReactNode;
  /** Replaces the panels and control bar (planner confirmation). */
  confirmation?: ReactNode;
  overlay?: VoiceRoomShellOverlay;
  /** Live audio elements are attached here. */
  audioHostRef?: RefObject<HTMLDivElement | null>;
  ended?: VoiceRoomShellEnded;
}

/**
 * The single presentational shell for the planner and interview rooms. Runtime
 * behaviour — transport, ASR/TTS, turn submission, polling and lifecycle — is
 * owned by the adapter hook that supplies these props.
 */
export function VoiceRoomShell({
  title,
  subtitle,
  headerActions,
  agentTitle = "AI Interviewer",
  agentState,
  isAgentSpeaking,
  isUserSpeaking,
  muted,
  caption,
  agentCaption,
  candidateCaption,
  transcriptLines,
  onToggleMute,
  micActive,
  micDisabled,
  micStarting,
  typed,
  controlsExtra,
  footerBelow,
  notices,
  error,
  extraAfterError,
  confirmation,
  overlay,
  audioHostRef,
  ended,
}: VoiceRoomShellProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useOverlayFocusTrap(Boolean(overlay?.open), overlayRef, () => overlay?.onToggle());

  if (ended?.variant === "replace") {
    return (
      <section
        aria-label="Interview room"
        className="flex flex-col gap-3 rounded-2xl border border-emerald-400/40 bg-surface p-5 text-sm text-ink"
      >
        {ended.message}
      </section>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-2rem)] flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface px-5 py-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-ink">{title}</h1>
          <p className="mt-1 text-xs text-ink-muted">{subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {overlay ? (
            <button
              type="button"
              onClick={overlay.onToggle}
              className="btn-ghost"
            >
              {overlay.open ? (
                <X className="h-4 w-4" aria-hidden />
              ) : (
                <MessageSquare className="h-4 w-4" aria-hidden />
              )}
              {overlay.open ? "Hide live transcription" : "View live transcription"}
            </button>
          ) : null}
          {headerActions}
        </div>
      </header>

      {confirmation ? (
        confirmation
      ) : (
        <>
          <VoiceRoomPanels
            isAgentSpeaking={isAgentSpeaking}
            isUserSpeaking={isUserSpeaking}
            muted={muted}
            caption={caption}
            agentCaption={agentCaption}
            candidateCaption={candidateCaption}
            transcriptLines={transcriptLines}
            onToggleMute={onToggleMute}
            showMicControl={false}
            agentTitle={agentTitle}
            agentState={agentState}
          />

          {ended?.variant === "inline" ? (
            <div className="rounded-2xl border border-emerald-400/40 bg-surface p-5 text-sm text-ink">
              {ended.message}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-2">
                <MicButton
                  active={micActive}
                  onToggle={onToggleMute}
                  disabled={micDisabled || micStarting}
                  starting={micStarting}
                />
                {typed ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      typed.onSubmit();
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2"
                  >
                    <input
                      value={typed.value}
                      onChange={(event) => typed.onChange(event.target.value)}
                      maxLength={typed.maxLength}
                      aria-label={typed.ariaLabel}
                      placeholder={typed.placeholder ?? "Or type your answer…"}
                      disabled={typed.inputDisabled}
                      className="h-11 min-w-0 flex-1 rounded-full border border-line bg-raised px-5 text-sm text-ink outline-none placeholder:text-ink-muted focus:border-emerald-400/70 disabled:cursor-not-allowed disabled:opacity-60"
                    />
                    <button
                      type="submit"
                      disabled={typed.submitDisabled}
                      className={
                        typed.submitVariant === "primary"
                          ? "btn-primary"
                          : "inline-flex h-11 shrink-0 items-center gap-2 rounded-full border border-line px-5 text-sm text-ink-soft disabled:cursor-not-allowed disabled:opacity-60"
                      }
                    >
                      {typed.submitPending ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                      ) : (
                        <Send className="h-4 w-4" aria-hidden />
                      )}
                      {typed.submitLabel ?? "Send"}
                    </button>
                  </form>
                ) : null}
                {controlsExtra}
              </div>
              {footerBelow}
            </>
          )}
        </>
      )}

      {audioHostRef ? <div ref={audioHostRef} aria-hidden /> : null}
      {notices}
      {error ? (
        <p className="text-sm text-red-400" role="alert">
          {error}
        </p>
      ) : null}
      {extraAfterError}

      {overlay?.open ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/60"
          role="dialog"
          aria-modal="true"
          aria-labelledby={overlay.headingId}
          aria-label={overlay.ariaLabel}
        >
          <button
            type="button"
            aria-label="Close live transcription"
            onClick={overlay.onToggle}
            className="absolute inset-0 cursor-default"
          />
          <div
            ref={overlayRef}
            tabIndex={-1}
            className="relative z-10 flex h-full w-full max-w-md flex-col gap-3 overflow-y-auto border-l border-line bg-surface p-5 outline-none"
          >
            <div className="flex items-center justify-between">
              <h2
                id={overlay.headingId}
                className="font-display text-lg font-semibold text-ink"
              >
                {overlay.title ?? "Live transcription"}
              </h2>
              <button
                type="button"
                onClick={overlay.onToggle}
                className="btn-ghost"
                aria-label="Close live transcription"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
            {overlay.children ?? (
              <p className="text-sm text-ink-muted">
                {overlay.emptyMessage ?? "The conversation will appear here as it happens."}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
