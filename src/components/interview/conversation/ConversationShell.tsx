"use client";

import type { ReactNode, RefObject } from "react";
import {
  VoiceRoomShell,
  type VoiceRoomShellOverlay,
} from "@/components/interview/VoiceRoomShell";
import { shellBaseProps } from "./shell-props";
import type { ConversationRoomView } from "./use-conversation-room";

/**
 * The only per-surface text. If a planner and an interviewer need to differ in
 * anything other than this object (or the untouched `extras`), the mapping is
 * missing a shared rule - fix it in `shell-props.ts` instead of forking pages.
 */
export interface ConversationShellCopy {
  title: string;
  subtitle: ReactNode;
  typedAriaLabel: string;
  /** Omit to let the shell render its own fallback placeholder. */
  typedPlaceholder?: string;
  /** `primary` is the interview answer bar; `outline` the planner bar. */
  typedSubmitVariant?: "outline" | "primary";
  /** Omit to let the shell label the typed submit control itself. */
  typedSubmitLabel?: string;
  /** Shown once the view reports status "done". */
  endedMessage: string;
  /** Omit to let the shell title the overlay "Live transcription". */
  overlayTitle?: string;
  /** Omit to use the view's own empty message. */
  overlayEmpty?: string;
}

/**
 * Presentation that is not the room's copy: header controls, extra controls,
 * footer, notices, confirmation replacement and the audio host. Everything is
 * forwarded untouched, so a surface cannot change how the shared props behave.
 */
export interface ConversationShellExtras {
  headerActions?: ReactNode;
  controlsExtra?: ReactNode;
  footerBelow?: ReactNode;
  notices?: ReactNode;
  /** Rendered after the error, e.g. a completion retry button. */
  extraAfterError?: ReactNode;
  confirmation?: ReactNode;
  audioHostRef?: RefObject<HTMLDivElement | null>;
}

export interface ConversationShellProps {
  view: ConversationRoomView;
  copy: ConversationShellCopy;
  extras?: ConversationShellExtras;
  /**
   * How the terminal state is presented. `inline` keeps the panels visible and
   * replaces the answer bar; `replace` shows only the ended notice. Chosen by
   * the surface because it is layout, not wording.
   *
   * Defaults to `inline` so a finished conversation leaves its transcript on
   * screen until the owner leaves the page.
   */
  endedVariant?: "inline" | "replace";
}

/**
 * Render the shared conversation view through the existing voice shell.
 *
 * Behaviour comes from `shellBaseProps`; titles and labels come from `copy`;
 * everything else is forwarded as-is. Pages must not assemble
 * `VoiceRoomShell` themselves, or the planner and the interviewer can drift
 * again.
 */
export function ConversationShell({
  view,
  copy,
  extras,
  endedVariant = "inline",
}: ConversationShellProps) {
  const base = shellBaseProps(view);

  const overlay: VoiceRoomShellOverlay = {
    // The shell owns the focus trap and asks the overlay for open/onToggle; the
    // view owns the heading id so the trigger and dialog stay associated.
    open: view.overlay.open,
    onToggle: view.overlay.onToggle,
    headingId: view.overlay.headingId,
    title: copy.overlayTitle,
    emptyMessage: copy.overlayEmpty ?? view.overlay.emptyMessage,
    children:
      view.overlay.lines.length === 0 ? undefined : (
        <div className="flex flex-col gap-2 text-left">
          {view.overlay.lines.map((line, index) => (
            <p key={`${line.speaker}-${index}`} className="text-sm leading-relaxed text-ink-soft">
              <span className="font-semibold text-ink">{line.speaker}:</span> {line.text}
            </p>
          ))}
        </div>
      ),
  };

  const ended =
    view.status === "done"
      ? { message: copy.endedMessage, variant: endedVariant }
      : undefined;

  return (
    <VoiceRoomShell
      {...base}
      title={copy.title}
      subtitle={copy.subtitle}
      typed={{
        ...base.typed,
        ariaLabel: copy.typedAriaLabel,
        placeholder: copy.typedPlaceholder,
        submitVariant: copy.typedSubmitVariant,
        submitLabel: copy.typedSubmitLabel,
      }}
      overlay={overlay}
      ended={ended}
      headerActions={extras?.headerActions}
      controlsExtra={extras?.controlsExtra}
      footerBelow={extras?.footerBelow}
      notices={extras?.notices}
      extraAfterError={extras?.extraAfterError}
      confirmation={extras?.confirmation}
      audioHostRef={extras?.audioHostRef}
    />
  );
}
