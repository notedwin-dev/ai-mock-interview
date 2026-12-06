/**
 * The one mapping from the shared conversation view model to the behaviour
 * bearing props of the existing voice shell.
 *
 * The planner and the interviewer must not each decide what "muted" or
 * "micStarting" means: every rule that changes runtime behaviour is derived
 * here, and a page may only supply presentation (see ConversationShell). This
 * module is pure so it can be unit-tested without React or a DOM.
 *
 * No value is invented for a field the view model does not expose. Where the
 * shell needs one anyway (the typed fallback's labels and pending state), the
 * choice is documented on the field and ConversationShell may override only the
 * presentation half.
 */

import type {
  ConversationRoomView,
  ConversationTranscriptLine,
} from "./use-conversation-room";
import type {
  VoiceRoomShellProps,
  VoiceRoomShellTypedInput,
} from "@/components/interview/VoiceRoomShell";

/** Browser-side bound for one typed answer. The server re-validates it. */
export const CONVERSATION_TYPED_MAX_LENGTH = 2000;

/**
 * Neutral fallback label. Surfaces pass their own wording through
 * ConversationShell's `copy.typedAriaLabel`; this value only keeps the base
 * mapping self-contained and accessible when used on its own.
 */
export const DEFAULT_TYPED_ARIA_LABEL = "Type your answer";

/**
 * Every behaviour-bearing shell prop, plus the typed fallback. `title` and
 * `subtitle` are deliberately absent: they are presentation and arrive through
 * `copy`. All members are also members of `VoiceRoomShellProps`.
 */
export type ConversationShellBaseProps = Pick<
  VoiceRoomShellProps,
  | "isAgentSpeaking"
  | "isUserSpeaking"
  | "muted"
  | "micActive"
  | "micStarting"
  | "onToggleMute"
  | "transcriptLines"
  | "candidateCaption"
  | "agentCaption"
  | "error"
> & {
  /** Always present: both surfaces offer the typed fallback. */
  typed: VoiceRoomShellTypedInput;
};

/**
 * A typed submit is refused while the draft is blank and once the conversation
 * has stopped accepting answers. The hook enforces the same rules; disabling
 * the control here keeps the UI from inviting an action that cannot happen.
 */
function typedSubmitDisabled(view: ConversationRoomView): boolean {
  if (view.typedDraft.trim() === "") return true;
  return view.status === "finishing" || view.status === "done";
}

/**
 * Derive the shared behaviour props. This is the only place that decides:
 * - `muted` is the inverse of the microphone being on,
 * - `micStarting` is a busy microphone that is not yet on (a busy microphone
 *   that is on is stopping, not starting),
 * - a typed submit posts the draft currently in the view.
 */
export function shellBaseProps(view: ConversationRoomView): ConversationShellBaseProps {
  const transcriptLines: readonly ConversationTranscriptLine[] = view.transcriptLines;
  return {
    isAgentSpeaking: view.isAgentSpeaking,
    isUserSpeaking: view.isUserSpeaking,
    muted: !view.micOn,
    micActive: view.micOn,
    // micBusy while off means permission/handshake is pending; while on it means
    // a mute (stop + flush) is in flight, which must not look like a start.
    micStarting: view.micBusy && !view.micOn,
    onToggleMute: view.onToggleMute,
    transcriptLines,
    candidateCaption: view.candidateCaption,
    // The view model has no per-speaker interviewer caption. The newest
    // interviewer line already arrives through transcriptLines, which the shell
    // renders in preference to per-speaker captions. Passing undefined keeps
    // this honest instead of fabricating a second caption from the transcript.
    agentCaption: undefined,
    error: view.error,
    typed: {
      value: view.typedDraft,
      onChange: view.setTypedDraft,
      // The shell's typed form takes no argument and reads `value`, so the
      // current draft is the text submitted. The hook trims it and ignores an
      // empty draft.
      onSubmit: () => view.submitTyped(view.typedDraft),
      maxLength: CONVERSATION_TYPED_MAX_LENGTH,
      ariaLabel: DEFAULT_TYPED_ARIA_LABEL,
      // No placeholder in the view model and no need for one here: leaving it
      // undefined lets the shell render its own fallback. ConversationShell
      // supplies `copy.typedPlaceholder` when a surface wants different wording.
      placeholder: undefined,
      // The view model exposes no input lock. The hook already ignores typed
      // submits after completion, so the field stays editable and only the
      // submit control is disabled (`typedSubmitDisabled`).
      inputDisabled: false,
      submitDisabled: typedSubmitDisabled(view),
      // The view model exposes no typed-request phase. A pending typed submit is
      // invisible to the shell today; claiming one would invent state.
      submitPending: false,
    },
  };
}
