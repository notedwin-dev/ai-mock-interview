import { describe, expect, it } from "vitest";
import type { ConversationLine } from "./contract";
import {
  EMPTY_CONVERSATION_MESSAGE,
  nextCaption,
  overlayModel,
  panelLines,
  reconcile,
  speakerLabel,
  type PersistedTurn,
} from "./projection";

function line(overrides: Partial<ConversationLine> = {}): ConversationLine {
  return { speaker: "interviewer", text: "Hello", final: true, ...overrides };
}

describe("speaker labels", () => {
  it("maps each role to the one label both surfaces show", () => {
    expect(speakerLabel("interviewer")).toBe("AI Interviewer");
    expect(speakerLabel("candidate")).toBe("You");
  });

  it("labels panel and overlay lines with the same strings", () => {
    const lines = [
      line({ speaker: "interviewer", text: "Tell me about yourself." }),
      line({ speaker: "candidate", text: "I build web applications." }),
    ];
    expect(panelLines(lines).map((entry) => entry.speaker)).toEqual([
      "AI Interviewer",
      "You",
    ]);
    expect(overlayModel(lines).lines.map((entry) => entry.speaker)).toEqual([
      "AI Interviewer",
      "You",
    ]);
  });
});

describe("panelLines", () => {
  it("shows the newest two lines, oldest first, by default", () => {
    const lines = ["one", "two", "three", "four"].map((text) =>
      line({ text, final: true }),
    );
    expect(panelLines(lines).map((entry) => entry.text)).toEqual(["three", "four"]);
  });

  it("respects an explicit limit and returns an empty panel for limit zero", () => {
    const lines = ["one", "two", "three"].map((text) => line({ text }));
    expect(panelLines(lines, 1).map((entry) => entry.text)).toEqual(["three"]);
    expect(panelLines(lines, 0)).toEqual([]);
  });

  it("marks a partial line so the UI can style it", () => {
    const lines = [
      line({ text: "How did you handle that?", final: true }),
      line({ speaker: "candidate", text: "I started by", final: false }),
    ];
    expect(panelLines(lines)).toEqual([
      {
        speaker: "AI Interviewer",
        text: "How did you handle that?",
        partial: false,
      },
      { speaker: "You", text: "I started by", partial: true },
    ]);
  });

  it("skips blank lines without consuming a panel slot", () => {
    const lines = [
      line({ text: "first" }),
      line({ text: "   " }),
      line({ text: "second" }),
      line({ text: "" }),
    ];
    expect(panelLines(lines).map((entry) => entry.text)).toEqual(["first", "second"]);
  });
});

describe("overlayModel", () => {
  it("keeps the full conversation in order and marks partials", () => {
    const lines = [
      line({ speaker: "interviewer", text: "Question one", final: true }),
      line({ speaker: "candidate", text: "Answer one", final: true }),
      line({ speaker: "interviewer", text: "Question two", final: false }),
      line({ speaker: "candidate", text: "   ", final: false }),
    ];
    const overlay = overlayModel(lines);
    expect(overlay.lines.map((entry) => entry.text)).toEqual([
      "Question one",
      "Answer one",
      "Question two",
    ]);
    expect(overlay.lines.map((entry) => entry.partial)).toEqual([false, false, true]);
  });

  it("exposes the heading, empty message and caller-owned open state", () => {
    expect(overlayModel([], true)).toEqual({
      open: true,
      headingId: "live-transcript-heading",
      emptyMessage: EMPTY_CONVERSATION_MESSAGE,
      lines: [],
    });
    expect(overlayModel([]).open).toBe(false);
  });
});

describe("reconcile", () => {
  it("matches a truncated live caption to its longer persisted turn by id", () => {
    const answer =
      "I led the migration of our billing service to a queue based architecture and reduced latency";
    const persisted: PersistedTurn[] = [
      { speaker: "candidate", text: `${answer} from 900 ms to under 200 ms`, itemId: "cand-7" },
    ];
    const live = [
      line({ speaker: "candidate", text: answer.slice(0, 40), itemId: "cand-7" }),
    ];
    const merged = reconcile(persisted, live);
    expect(merged).toEqual([
      {
        speaker: "candidate",
        text: `${answer} from 900 ms to under 200 ms`,
        itemId: "cand-7",
        final: true,
      },
    ]);
  });

  it("falls back to speaker and text for rows stored before ids existed", () => {
    const persisted: PersistedTurn[] = [
      { speaker: "interviewer", text: "Tell me about yourself." },
    ];
    const live = [
      line({ speaker: "interviewer", text: "Tell me about yourself.", itemId: "agent-1" }),
    ];
    expect(reconcile(persisted, live)).toEqual([
      {
        speaker: "interviewer",
        text: "Tell me about yourself.",
        final: true,
      },
    ]);
  });

  it("does not absorb a new-id answer into an older persisted turn with the same words", () => {
    const persisted: PersistedTurn[] = [
      { speaker: "candidate", text: "Yes", itemId: "cand-1" },
    ];
    // The candidate says the same word again; the new turn has its own id, so
    // the text fallback must not attach it to the already-persisted row.
    const live = [
      line({ speaker: "candidate", text: "Yes", itemId: "cand-2", final: true }),
    ];
    const merged = reconcile(persisted, live);
    expect(merged).toHaveLength(2);
    expect(merged.map((entry) => entry.itemId)).toEqual(["cand-1", "cand-2"]);
  });

  it("does not match identical text from a different speaker", () => {
    const persisted: PersistedTurn[] = [{ speaker: "candidate", text: "Yes" }];
    const live = [line({ speaker: "interviewer", text: "Yes", itemId: "agent-2" })];
    expect(reconcile(persisted, live)).toHaveLength(2);
  });

  it("keeps duplicate persisted rows as distinct turns", () => {
    const persisted: PersistedTurn[] = [
      { speaker: "candidate", text: "Yes" },
      { speaker: "candidate", text: "Yes" },
    ];
    const live = [line({ speaker: "candidate", text: "Yes" })];
    const merged = reconcile(persisted, live);
    expect(merged).toHaveLength(2);
    expect(merged.map((entry) => entry.text)).toEqual(["Yes", "Yes"]);
  });

  it("appends live-only lines once, in arrival order", () => {
    const persisted: PersistedTurn[] = [
      { speaker: "interviewer", text: "Why this role?", itemId: "agent-1" },
    ];
    const live = [
      line({ speaker: "candidate", text: "Because it fits.", itemId: "cand-1" }),
      line({ speaker: "candidate", text: "And I like the team.", itemId: "cand-2" }),
      line({ speaker: "candidate", text: "Because it fits.", itemId: "cand-1" }),
    ];
    const merged = reconcile(persisted, live);
    expect(merged.map((entry) => entry.text)).toEqual([
      "Why this role?",
      "Because it fits.",
      "And I like the team.",
    ]);
  });

  it("keeps a repeated identical answer when it comes from a distinct item", () => {
    const live = [
      line({ speaker: "candidate", text: "Yes", itemId: "cand-1", final: true }),
      line({ speaker: "candidate", text: "Yes", itemId: "cand-2", final: true }),
    ];
    expect(reconcile([], live)).toHaveLength(2);
  });

  it("appends an item-less repeated line only once", () => {
    const live = [
      line({ speaker: "candidate", text: "Mixed interview." }),
      line({ speaker: "candidate", text: "Mixed interview." }),
    ];
    expect(reconcile([], live)).toHaveLength(1);
  });

  it("never drops a persisted line and preserves live partial state", () => {
    const persisted: PersistedTurn[] = [
      { speaker: "interviewer", text: "Question one", itemId: "agent-1" },
      { speaker: "candidate", text: "Answer one", itemId: "cand-1" },
    ];
    const live = [
      line({ speaker: "interviewer", text: "Question two", itemId: "agent-2", final: false }),
    ];
    const merged = reconcile(persisted, live);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toEqual({
      speaker: "interviewer",
      text: "Question one",
      itemId: "agent-1",
      final: true,
    });
    expect(merged[2]).toEqual({
      speaker: "interviewer",
      text: "Question two",
      itemId: "agent-2",
      final: false,
    });
  });

  it("does not duplicate the 1001-character caption after a reload echo", () => {
    const answer = "a".repeat(1001);
    const persisted: PersistedTurn[] = [
      { speaker: "candidate", text: answer, itemId: "cand-42" },
    ];
    const live = [
      line({
        speaker: "candidate",
        text: answer.slice(0, 1000),
        itemId: "cand-42",
      }),
    ];
    const merged = reconcile(persisted, live);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.text).toBe(answer);
    expect(merged[0]?.itemId).toBe("cand-42");
  });
});

describe("nextCaption", () => {
  it("updates a streaming caption in place when the item id matches", () => {
    const current = [line({ text: "I started", itemId: "cand-1", final: false })];
    const next = nextCaption(
      current,
      line({ text: "I started by measuring", itemId: "cand-1", final: false }),
    );
    expect(next).toHaveLength(1);
    expect(next[0]?.text).toBe("I started by measuring");
    expect(next).not.toBe(current);
  });

  it("upgrades the same item from partial to final without a second line", () => {
    let current = [line({ text: "I started", itemId: "cand-1", final: false })];
    current = nextCaption(
      current,
      line({ text: "I started by measuring", itemId: "cand-1", final: true }),
    );
    expect(current).toHaveLength(1);
    expect(current[0]).toEqual({
      speaker: "interviewer",
      text: "I started by measuring",
      itemId: "cand-1",
      final: true,
    });
  });

  it("appends a caption with a new item id", () => {
    const current = [line({ text: "First", itemId: "cand-1" })];
    const next = nextCaption(current, line({ text: "Second", itemId: "cand-2" }));
    expect(next.map((entry) => entry.text)).toEqual(["First", "Second"]);
  });

  it("updates an id-less streaming line but never merges into a final one", () => {
    let current: ConversationLine[] = [
      line({ speaker: "candidate", text: "I worked", final: false }),
    ];
    current = nextCaption(
      current,
      line({ speaker: "candidate", text: "I worked on billing", final: false }),
    );
    expect(current).toHaveLength(1);
    expect(current[0]?.text).toBe("I worked on billing");

    current = nextCaption(
      current,
      line({ speaker: "candidate", text: "I worked on billing", final: true }),
    );
    current = nextCaption(current, line({ speaker: "candidate", text: "Next answer" }));
    expect(current.map((entry) => entry.text)).toEqual([
      "I worked on billing",
      "Next answer",
    ]);
  });

  it("never downgrades a final caption to a partial one", () => {
    const current = [line({ text: "Complete", itemId: "cand-1", final: true })];
    expect(
      nextCaption(current, line({ text: "Complete but partial", itemId: "cand-1", final: false })),
    ).toBe(current);
  });

  it("ignores blank text", () => {
    const current = [line({ text: "Kept", itemId: "cand-1" })];
    expect(nextCaption(current, line({ text: "   ", itemId: "cand-1" }))).toBe(current);
  });
});
