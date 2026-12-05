"use client";

import { Loader2, Mic, MicOff } from "lucide-react";

/**
 * One visual contract for the candidate microphone across every room:
 *
 * - ON  -> green filled pill, Mic icon, visible "Mic on"
 * - OFF -> neutral pill, MicOff icon, visible "Mic off"
 *
 * The icon always describes the CURRENT STATE, never the click action, and the
 * visible label makes the state unambiguous without relying on colour alone.
 */
export function MicButton({
  active,
  onToggle,
  disabled = false,
  starting = false,
  className = "",
}: {
  /** True when the microphone is capturing (unmuted). */
  active: boolean;
  onToggle: () => void;
  disabled?: boolean;
  /** Permission/bridge handshake is pending; show progress, not "Mic off". */
  starting?: boolean;
  className?: string;
}) {
  const stateClass = active
    ? "border-emerald-400 bg-emerald-400 text-emerald-950 hover:bg-emerald-300"
    : "border-line bg-raised text-ink-soft hover:border-ink-muted hover:text-ink";

  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled || starting}
      aria-label={
        starting
          ? "Starting microphone."
          : active
            ? "Microphone on. Click to mute."
            : "Microphone off. Click to unmute."
      }
      aria-pressed={active}
      title={
        starting
          ? "Starting microphone…"
          : active
            ? "Microphone on - click to mute"
            : "Microphone off - click to unmute"
      }
      className={`inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-full border px-3 text-xs font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 sm:px-4 sm:text-sm ${stateClass} ${className}`}
    >
      {starting ? (
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
      ) : active ? (
        <Mic className="h-4 w-4" aria-hidden />
      ) : (
        <MicOff className="h-4 w-4" aria-hidden />
      )}
      <span>{starting ? "Mic starting…" : active ? "Mic on" : "Mic off"}</span>
    </button>
  );
}
