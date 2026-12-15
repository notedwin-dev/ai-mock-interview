import { describe, expect, it } from "vitest";
import type {
  ConversationEvent,
  ConversationLine,
  ConversationStatus,
} from "./contract";
import {
  canSubmit,
  conversationLines,
  initialConversationState,
  isBusy,
  latestCandidateCaption,
  latestInterviewerLine,
  micAllowed,
  reduceConversation,
  statusAfterMic,
  type ConversationState,
} from "./state";

function run(
  events: ConversationEvent[],
  from: ConversationState = initialConversationState(),
): ConversationState {
  return events.reduce(reduceConversation, from);
}

function stateAt(
  status: ConversationStatus,
  speaking = false,
): ConversationState {
  return { ...initialConversationState(), status, speaking };
}

describe("initialConversationState", () => {
  it("starts idle with nothing to show", () => {
    expect(initialConversationState()).toEqual({
      status: "idle",
      lines: [],
      speaking: false,
      error: null,
      readyToFinish: false,
      committedTurns: [],
    });
  });
});

describe("status events", () => {
  it("sets the status", () => {
    expect(run([{ type: "status", status: "connecting" }]).status).toBe(
      "connecting",
    );
    expect(run([{ type: "status", status: "listening" }]).status).toBe(
      "listening",
    );
  });

  it("leaves speaking alone for a non-terminal status", () => {
    const next = run([{ type: "status", status: "thinking" }], stateAt("speaking", true));
    expect(next.status).toBe("thinking");
    expect(next.speaking).toBe(true);
  });

  it("clears speaking when the status reaches done or error", () => {
    const done = run([{ type: "status", status: "done" }], stateAt("speaking", true));
    expect(done.status).toBe("done");
    expect(done.speaking).toBe(false);

    const failed = run([{ type: "status", status: "error" }], stateAt("speaking", true));
    expect(failed.status).toBe("error");
    expect(failed.speaking).toBe(false);
  });

  it("does not touch lines, committed turns or completion state", () => {
    const next = run([{ type: "status", status: "listening" }]);
    expect(next.lines).toEqual([]);
    expect(next.committedTurns).toEqual([]);
    expect(next.readyToFinish).toBe(false);
    expect(next.error).toBeNull();
  });
});

describe("opening", () => {
  it("records a final interviewer line", () => {
    const next = run([{ type: "opening", text: "Hello, shall we begin?" }]);
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Hello, shall we begin?", final: true },
    ]);
  });

  it("never records a candidate line", () => {
    const next = run([{ type: "opening", text: "Welcome." }]);
    expect(next.lines.every((line) => line.speaker === "interviewer")).toBe(true);
    expect(latestCandidateCaption(next)).toBeNull();
  });

  it("ignores a blank opening", () => {
    expect(run([{ type: "opening", text: "   " }]).lines).toEqual([]);
  });
});

describe("caption events", () => {
  it("updates a partial caption in place by item id", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "Hel", itemId: "a", final: false },
      { type: "caption", speaker: "candidate", text: "Hello", itemId: "a", final: false },
      { type: "caption", speaker: "candidate", text: "Hello there", itemId: "a", final: false },
    ]);
    expect(next.lines).toEqual([
      { speaker: "candidate", text: "Hello there", itemId: "a", final: false },
    ]);
  });

  it("marks the matching partial final without adding a line", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "My answer", itemId: "a", final: false },
      { type: "caption", speaker: "candidate", text: "My answer.", itemId: "a", final: true },
    ]);
    expect(next.lines).toEqual([
      { speaker: "candidate", text: "My answer.", itemId: "a", final: true },
    ]);
  });

  it("keeps distinct items that carry identical text", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "Yes", itemId: "a", final: true },
      { type: "caption", speaker: "candidate", text: "Yes", itemId: "b", final: true },
    ]);
    expect(next.lines).toHaveLength(2);
    expect(next.lines.map((line) => line.itemId)).toEqual(["a", "b"]);
  });

  it("drops a replayed final item instead of duplicating it", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "Done", itemId: "a", final: true },
      { type: "caption", speaker: "candidate", text: "Done", itemId: "a", final: true },
    ]);
    expect(next.lines).toHaveLength(1);
  });

  it("does not revise a final line with a late final or partial packet", () => {
    const base = run([
      { type: "caption", speaker: "candidate", text: "Done", itemId: "a", final: true },
    ]);
    const lateFinal = run(
      [{ type: "caption", speaker: "candidate", text: "Done!", itemId: "a", final: true }],
      base,
    );
    const latePartial = run(
      [{ type: "caption", speaker: "candidate", text: "Do", itemId: "a", final: false }],
      base,
    );
    expect(lateFinal).toEqual(base);
    expect(latePartial).toEqual(base);
  });

  it("appends a caption that has no item id, because it has no identity to update", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "One", final: false },
      { type: "caption", speaker: "candidate", text: "One", final: false },
    ]);
    expect(next.lines).toHaveLength(2);
  });

  it("ignores blank captions", () => {
    const next = run([{ type: "caption", speaker: "candidate", text: "  ", final: false }]);
    expect(next.lines).toEqual([]);
  });

  it("tracks the newest candidate and interviewer lines", () => {
    const next = run([
      { type: "opening", text: "Question one" },
      { type: "caption", speaker: "candidate", text: "Answer one", itemId: "a", final: true },
      { type: "reply", text: "Question two", itemId: "b" },
      { type: "caption", speaker: "candidate", text: "Answer two", itemId: "c", final: false },
    ]);
    expect(latestCandidateCaption(next)).toEqual({
      speaker: "candidate",
      text: "Answer two",
      itemId: "c",
      final: false,
    });
    expect(latestInterviewerLine(next)).toEqual({
      speaker: "interviewer",
      text: "Question two",
      itemId: "b",
      final: true,
    });
  });
});

describe("reply events", () => {
  it("replaces a matching partial line in place", () => {
    const next = run([
      { type: "opening", text: "Question one" },
      { type: "caption", speaker: "interviewer", text: "Question t", itemId: "q2", final: false },
      { type: "reply", text: "Question two", itemId: "q2" },
    ]);
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Question one", final: true },
      { speaker: "interviewer", text: "Question two", itemId: "q2", final: true },
    ]);
  });

  it("appends a final interviewer line when no partial matches", () => {
    const next = run([{ type: "reply", text: "Next question", itemId: "q2" }]);
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Next question", itemId: "q2", final: true },
    ]);
  });

  it("appends a final interviewer line when the reply has no item id", () => {
    const next = run([{ type: "reply", text: "Next question" }]);
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Next question", final: true },
    ]);
  });

  it("ignores a blank reply", () => {
    expect(run([{ type: "reply", text: " " }]).lines).toEqual([]);
  });
});

describe("retract events", () => {
  it("removes a partial line and leaves the rest of the conversation intact", () => {
    const base = run([
      { type: "opening", text: "Question one" },
      { type: "caption", speaker: "candidate", text: "Half an ans", itemId: "a", final: false },
    ]);
    const next = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "a",
    });
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Question one", final: true },
    ]);
    // The retracted active line is gone; no older caption is restored.
    expect(latestCandidateCaption(next)).toBeNull();
  });

  it("removes a final line", () => {
    const base = run([
      { type: "caption", speaker: "candidate", text: "Full answer", itemId: "a", final: true },
    ]);
    const next = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "a",
    });
    expect(next.lines).toEqual([]);
  });

  it("returns the same state when the id is unknown", () => {
    const base = run([{ type: "opening", text: "Question one" }]);
    const next = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "missing",
    });
    expect(next).toBe(base);
  });

  it("accepts a caption re-emitted after a retract as a new line", () => {
    const base = run([
      { type: "opening", text: "Question one" },
      { type: "caption", speaker: "candidate", text: "First try", itemId: "a", final: false },
    ]);
    const retracted = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "a",
    });
    const next = reduceConversation(retracted, {
      type: "caption",
      speaker: "candidate",
      text: "Second try",
      itemId: "a",
      final: true,
    });
    expect(next.lines).toEqual([
      { speaker: "interviewer", text: "Question one", final: true },
      { speaker: "candidate", text: "Second try", itemId: "a", final: true },
    ]);
  });

  it("leaves a different item untouched", () => {
    const base = run([
      { type: "caption", speaker: "candidate", text: "First", itemId: "a", final: true },
      { type: "caption", speaker: "candidate", text: "Second", itemId: "b", final: false },
    ]);
    const next = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "a",
    });
    expect(next.lines).toEqual([
      { speaker: "candidate", text: "Second", itemId: "b", final: false },
    ]);
  });

  it("does not touch committed turns or a terminal status", () => {
    const base = run([
      { type: "turnCommitted", text: "Answer", source: "voice", id: "t1" },
      { type: "status", status: "done" },
      { type: "caption", speaker: "candidate", text: "Late caption", itemId: "a", final: true },
    ]);
    const next = reduceConversation(base, {
      type: "retract",
      speaker: "candidate",
      itemId: "a",
    });
    expect(next.lines).toEqual([]);
    expect(next.status).toBe("done");
    expect(next.committedTurns).toEqual(base.committedTurns);
  });
});

describe("speaking events", () => {
  it("toggles the flag without adding or removing lines", () => {
    const base = run([{ type: "opening", text: "Hello" }]);
    const on = reduceConversation(base, { type: "speaking", speaking: true });
    const off = reduceConversation(on, { type: "speaking", speaking: false });
    expect(on.speaking).toBe(true);
    expect(on.lines).toBe(base.lines);
    expect(off.speaking).toBe(false);
    expect(off.lines).toBe(base.lines);
  });
});

describe("turnCommitted events", () => {
  it("appends text and source once", () => {
    const next = run([
      { type: "turnCommitted", text: "I led the migration.", source: "voice" },
      { type: "turnCommitted", text: "I also mentored two engineers.", source: "typed" },
    ]);
    expect(next.committedTurns).toEqual([
      { text: "I led the migration.", source: "voice" },
      { text: "I also mentored two engineers.", source: "typed" },
    ]);
  });

  it("ignores the exact same text and source committed twice", () => {
    const next = run([
      { type: "turnCommitted", text: "Same answer", source: "voice" },
      { type: "turnCommitted", text: "Same answer", source: "voice" },
    ]);
    expect(next.committedTurns).toEqual([{ text: "Same answer", source: "voice" }]);
  });

  it("drops a replayed submission with the same id", () => {
    const next = run([
      { type: "turnCommitted", text: "Same answer", source: "voice", id: "turn-1" },
      { type: "turnCommitted", text: "Same answer", source: "voice", id: "turn-1" },
    ]);
    expect(next.committedTurns).toEqual([
      { text: "Same answer", source: "voice", id: "turn-1" },
    ]);
  });

  it("keeps the same text and source under different submission ids", () => {
    const next = run([
      { type: "turnCommitted", text: "Yes", source: "voice", id: "turn-1" },
      { type: "turnCommitted", text: "Yes", source: "voice", id: "turn-2" },
    ]);
    expect(next.committedTurns).toEqual([
      { text: "Yes", source: "voice", id: "turn-1" },
      { text: "Yes", source: "voice", id: "turn-2" },
    ]);
  });

  it("keeps an id-less submission that repeats an id-carrying one", () => {
    const next = run([
      { type: "turnCommitted", text: "Yes", source: "voice", id: "turn-1" },
      { type: "turnCommitted", text: "Yes", source: "voice" },
    ]);
    expect(next.committedTurns).toEqual([
      { text: "Yes", source: "voice", id: "turn-1" },
      { text: "Yes", source: "voice" },
    ]);
  });

  it("keeps the same text committed from a different source", () => {
    const next = run([
      { type: "turnCommitted", text: "Same answer", source: "voice" },
      { type: "turnCommitted", text: "Same answer", source: "typed" },
    ]);
    expect(next.committedTurns).toHaveLength(2);
  });

  it("ignores a blank turn", () => {
    expect(run([{ type: "turnCommitted", text: "  ", source: "voice" }]).committedTurns).toEqual(
      [],
    );
  });
});

describe("readyToFinish, done and error", () => {
  it("records the completion prompt", () => {
    const next = run([{ type: "readyToFinish" }]);
    expect(next.readyToFinish).toBe(true);
    expect(next.status).toBe("idle");
  });

  it("sets done and clears speaking", () => {
    const next = run([{ type: "done" }], stateAt("speaking", true));
    expect(next.status).toBe("done");
    expect(next.speaking).toBe(false);
  });

  it("records an error, sets the error status and clears speaking", () => {
    const error = { code: "save_failed", message: "Could not save.", retryable: true };
    const next = run([{ type: "error", error }], stateAt("speaking", true));
    expect(next.status).toBe("error");
    expect(next.error).toEqual(error);
    expect(next.speaking).toBe(false);
  });
});

describe("selectors", () => {
  it("returns an ordered copy of the lines", () => {
    const next = run([
      { type: "opening", text: "First" },
      { type: "caption", speaker: "candidate", text: "Second", itemId: "a", final: true },
    ]);
    const lines = conversationLines(next);
    expect(lines.map((line) => line.text)).toEqual(["First", "Second"]);
    expect(lines).not.toBe(next.lines);

    lines.pop();
    expect(next.lines).toHaveLength(2);
  });

  it("returns null when there is no matching line", () => {
    const empty = initialConversationState();
    expect(latestCandidateCaption(empty)).toBeNull();
    expect(latestInterviewerLine(empty)).toBeNull();
  });

  it("returns copies so selector results cannot mutate state", () => {
    const next = run([
      { type: "caption", speaker: "candidate", text: "Answer", itemId: "a", final: true },
    ]);
    const candidate = latestCandidateCaption(next) as ConversationLine;
    candidate.text = "Changed";
    expect(next.lines[0].text).toBe("Answer");
  });

  it("allows submitting only in ready, listening or thinking", () => {
    const truthy: ConversationStatus[] = ["ready", "listening", "thinking"];
    const falsy: ConversationStatus[] = [
      "idle",
      "connecting",
      "speaking",
      "finishing",
      "done",
      "error",
    ];
    for (const status of truthy) {
      expect(canSubmit(stateAt(status))).toBe(true);
    }
    for (const status of falsy) {
      expect(canSubmit(stateAt(status))).toBe(false);
    }
  });

  it("reports busy while speaking or preparing a turn", () => {
    expect(isBusy(stateAt("idle"))).toBe(false);
    expect(isBusy(stateAt("ready"))).toBe(false);
    expect(isBusy(stateAt("listening"))).toBe(false);
    expect(isBusy(stateAt("listening", true))).toBe(true);
    expect(isBusy(stateAt("connecting"))).toBe(true);
    expect(isBusy(stateAt("thinking"))).toBe(true);
    expect(isBusy(stateAt("finishing"))).toBe(true);
    expect(isBusy(stateAt("done"))).toBe(false);
    expect(isBusy(stateAt("error"))).toBe(false);
  });
});

describe("micAllowed", () => {
  it("allows the mic in every conversational state that is not terminal", () => {
    for (const status of ["idle", "connecting", "ready", "listening", "thinking"] as const) {
      expect(micAllowed(stateAt(status))).toBe(true);
    }
  });

  it("blocks the mic while the interviewer is speaking", () => {
    expect(micAllowed(stateAt("speaking", true))).toBe(false);
    expect(micAllowed(stateAt("listening", true))).toBe(false);
    expect(micAllowed(stateAt("ready", true))).toBe(false);
  });

  it("blocks the mic while finishing or after done or error", () => {
    expect(micAllowed(stateAt("finishing"))).toBe(false);
    expect(micAllowed(stateAt("done"))).toBe(false);
    expect(micAllowed(stateAt("error"))).toBe(false);
  });
});

describe("statusAfterMic", () => {
  it("starts listening when the mic is turned on where an answer is accepted", () => {
    expect(statusAfterMic(stateAt("ready"), true)).toBe("listening");
    expect(statusAfterMic(stateAt("listening"), true)).toBe("listening");
    expect(statusAfterMic(stateAt("thinking"), true)).toBe("listening");
  });

  it("leaves the status alone when the mic cannot start an answer", () => {
    expect(statusAfterMic(stateAt("idle"), true)).toBe("idle");
    expect(statusAfterMic(stateAt("connecting"), true)).toBe("connecting");
    expect(statusAfterMic(stateAt("speaking", true), true)).toBe("speaking");
    expect(statusAfterMic(stateAt("finishing"), true)).toBe("finishing");
    expect(statusAfterMic(stateAt("done"), true)).toBe("done");
    expect(statusAfterMic(stateAt("error"), true)).toBe("error");
  });

  it("returns to ready when the mic stops while listening", () => {
    expect(statusAfterMic(stateAt("listening"), false)).toBe("ready");
  });

  it("leaves the status alone when the mic stops in any other state", () => {
    expect(statusAfterMic(stateAt("ready"), false)).toBe("ready");
    expect(statusAfterMic(stateAt("thinking"), false)).toBe("thinking");
    expect(statusAfterMic(stateAt("idle"), false)).toBe("idle");
    expect(statusAfterMic(stateAt("done"), false)).toBe("done");
    expect(statusAfterMic(stateAt("error"), false)).toBe("error");
  });
});

describe("a full scripted conversation", () => {
  it("produces ordered lines and committed turns", () => {
    const next = run([
      { type: "status", status: "ready" },
      { type: "opening", text: "Welcome. Tell me about yourself." },
      { type: "speaking", speaking: true },
      { type: "speaking", speaking: false },
      { type: "status", status: "listening" },
      { type: "caption", speaker: "candidate", text: "I am a", itemId: "a", final: false },
      { type: "caption", speaker: "candidate", text: "I am a backend engineer.", itemId: "a", final: true },
      { type: "turnCommitted", text: "I am a backend engineer.", source: "voice" },
      { type: "status", status: "thinking" },
      { type: "reply", text: "What did you build?", itemId: "q2" },
      { type: "readyToFinish" },
      { type: "done" },
    ]);

    expect(next.status).toBe("done");
    expect(next.readyToFinish).toBe(true);
    expect(next.speaking).toBe(false);
    expect(next.lines.map((line) => [line.speaker, line.text, line.final])).toEqual([
      ["interviewer", "Welcome. Tell me about yourself.", true],
      ["candidate", "I am a backend engineer.", true],
      ["interviewer", "What did you build?", true],
    ]);
    expect(next.committedTurns).toEqual([
      { text: "I am a backend engineer.", source: "voice" },
    ]);
  });
});
