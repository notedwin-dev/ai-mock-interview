import { describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_TYPED_MAX_LENGTH,
  DEFAULT_TYPED_ARIA_LABEL,
  shellBaseProps,
} from "./shell-props";
import type {
  ConversationRoomView,
  ConversationTranscriptLine,
} from "./use-conversation-room";

function makeView(overrides: Partial<ConversationRoomView> = {}): ConversationRoomView {
  return {
    status: "ready",
    error: null,
    transcriptLines: [],
    overlay: {
      open: false,
      onToggle: () => {},
      headingId: "conversation-transcript-heading",
      emptyMessage: "The conversation will appear here as it happens.",
      lines: [],
    },
    candidateCaption: "",
    isUserSpeaking: false,
    isAgentSpeaking: false,
    micLevel: 0,
    micOn: false,
    micBusy: false,
    typedDraft: "",
    typedLocked: false,
    setTypedDraft: () => {},
    onToggleMute: () => {},
    submitTyped: () => {},
    retry: null,
    rejoinRequired: false,
    finish: () => {},
    ...overrides,
  };
}

describe("shellBaseProps microphone mapping", () => {
  it("maps an off, idle microphone to muted without a start", () => {
    const props = shellBaseProps(makeView({ micOn: false, micBusy: false }));
    expect(props.muted).toBe(true);
    expect(props.micActive).toBe(false);
    expect(props.micStarting).toBe(false);
  });

  it("reports starting only while a busy microphone is still off", () => {
    const props = shellBaseProps(makeView({ micOn: false, micBusy: true }));
    expect(props.muted).toBe(true);
    expect(props.micActive).toBe(false);
    expect(props.micStarting).toBe(true);
  });

  it("does not call a busy, live microphone a start", () => {
    const props = shellBaseProps(makeView({ micOn: true, micBusy: true }));
    expect(props.muted).toBe(false);
    expect(props.micActive).toBe(true);
    expect(props.micStarting).toBe(false);
  });

  it("maps a live, quiet microphone to unmuted and active", () => {
    const props = shellBaseProps(makeView({ micOn: true, micBusy: false }));
    expect(props.muted).toBe(false);
    expect(props.micActive).toBe(true);
    expect(props.micStarting).toBe(false);
  });

  it("forwards the speaker flags and the mute handler unchanged", () => {
    const onToggleMute = vi.fn();
    const props = shellBaseProps(
      makeView({ isUserSpeaking: true, isAgentSpeaking: false, onToggleMute }),
    );
    expect(props.isUserSpeaking).toBe(true);
    expect(props.isAgentSpeaking).toBe(false);
    expect(props.onToggleMute).toBe(onToggleMute);
  });
});

describe("shellBaseProps typed fallback", () => {
  it("wires the draft, change handler and a 2000 character bound", () => {
    const setTypedDraft = vi.fn();
    const props = shellBaseProps(
      makeView({ typedDraft: "my answer", setTypedDraft }),
    );
    expect(props.typed.value).toBe("my answer");
    expect(props.typed.onChange).toBe(setTypedDraft);
    expect(props.typed.maxLength).toBe(2000);
    expect(CONVERSATION_TYPED_MAX_LENGTH).toBe(2000);
  });

  it("submits the draft the view currently holds", () => {
    const submitTyped = vi.fn();
    const props = shellBaseProps(
      makeView({ typedDraft: "  a spoken answer  ", submitTyped }),
    );
    props.typed.onSubmit();
    expect(submitTyped).toHaveBeenCalledTimes(1);
    expect(submitTyped).toHaveBeenCalledWith("  a spoken answer  ");
  });

  it("uses the neutral accessibility default and leaves the placeholder to the shell", () => {
    const props = shellBaseProps(makeView());
    expect(props.typed.ariaLabel).toBe(DEFAULT_TYPED_ARIA_LABEL);
    expect(props.typed.placeholder).toBeUndefined();
    expect(props.typed.inputDisabled).toBe(false);
    expect(props.typed.submitPending).toBe(false);
  });

  it("locks the typed input while the plan is saving", () => {
    const view = { typedDraft: "answer", status: "ready" as const };
    // With a nonblank draft and a live status, Send is enabled until the lock
    // is the reason it stops, so the lock itself is what this asserts.
    expect(shellBaseProps(makeView(view)).typed.submitDisabled).toBe(false);
    const locked = shellBaseProps(makeView({ ...view, typedLocked: true }));
    expect(locked.typed.inputDisabled).toBe(true);
    expect(locked.typed.submitDisabled).toBe(true);
    expect(shellBaseProps(makeView({ ...view, typedLocked: false })).typed.inputDisabled).toBe(
      false,
    );
  });

  it("disables submit for a blank draft and for terminal statuses", () => {
    expect(shellBaseProps(makeView({ typedDraft: "" })).typed.submitDisabled).toBe(true);
    expect(shellBaseProps(makeView({ typedDraft: "   " })).typed.submitDisabled).toBe(true);
    expect(
      shellBaseProps(makeView({ typedDraft: "answer", status: "finishing" })).typed
        .submitDisabled,
    ).toBe(true);
    expect(
      shellBaseProps(makeView({ typedDraft: "answer", status: "done" })).typed
        .submitDisabled,
    ).toBe(true);
    expect(
      shellBaseProps(makeView({ typedDraft: "answer", status: "error" })).typed
        .submitDisabled,
    ).toBe(false);
  });

  it("keeps submit enabled with a draft in every non-terminal status", () => {
    for (const status of ["idle", "connecting", "ready", "listening", "thinking", "speaking"] as const) {
      expect(
        shellBaseProps(makeView({ status, typedDraft: "answer" })).typed.submitDisabled,
        status,
      ).toBe(false);
    }
  });
});

describe("shellBaseProps passthrough", () => {
  it("forwards the transcript array by reference", () => {
    const transcriptLines: ConversationTranscriptLine[] = [
      { speaker: "You", text: "Hello" },
      { speaker: "AI Interviewer", text: "Hi" },
    ];
    const props = shellBaseProps(makeView({ transcriptLines }));
    expect(props.transcriptLines).toBe(transcriptLines);
  });

  it("forwards the candidate caption and error values", () => {
    const props = shellBaseProps(
      makeView({ candidateCaption: "live words", error: "connection lost" }),
    );
    expect(props.candidateCaption).toBe("live words");
    expect(props.error).toBe("connection lost");
  });

  it("does not invent an agent caption the view does not expose", () => {
    const props = shellBaseProps(
      makeView({ candidateCaption: "live words" }),
    );
    expect(props.agentCaption).toBeUndefined();
  });

  it("does not carry presentation props into the base mapping", () => {
    const props = shellBaseProps(makeView());
    expect("title" in props).toBe(false);
    expect("subtitle" in props).toBe(false);
  });
});
