import { describe, expect, it } from "vitest";
import {
  applyCaptionLine,
  captionTranscriptLines,
  commitActiveCaption,
  emptyCaptionConversation,
  orderedCaptionLines,
  reconcileCaptionHistory,
  retractCaptionLine,
  type CaptionConversationState,
} from "@/lib/interview/caption-conversation";
import { completedPollPlan, realtimePlannerTranscriptView } from "./use-realtime-planner";

/**
 * The realtime planner receives per-speaker caption packets but used to show
 * only the newest replaceable line. These tests exercise the shaping used by
 * the hook's return: a speaker change commits the previous line, the panels get
 * the two newest labelled lines, and the overlay opens over the conversation.
 */
describe("realtime planner transcript", () => {
  it("keeps two speaker-labelled lines after captions from both speakers", () => {
    let conversation = emptyCaptionConversation();
    conversation = applyCaptionLine(conversation, {
      speaker: "agent",
      text: "Tell me about a project you led.",
    });
    // The candidate replying commits the agent line instead of replacing it.
    conversation = applyCaptionLine(conversation, {
      speaker: "candidate",
      text: "I led the checkout migration.",
    });

    const view = realtimePlannerTranscriptView({
      conversation,
      open: false,
      onToggle: () => undefined,
    });

    expect(view.transcriptLines).toEqual([
      { speaker: "AI Interviewer", text: "Tell me about a project you led." },
      { speaker: "You", text: "I led the checkout migration." },
    ]);
    expect(view.overlay.open).toBe(false);
    expect(typeof view.overlay.onToggle).toBe("function");
    expect(view.overlay.headingId).toBe("live-transcript-heading");
    expect(view.overlay.emptyMessage).toBe(
      "The conversation will appear here as it happens.",
    );
    expect(view.overlay.children).toBeTruthy();
  });

  it("toggles the transcript overlay through the returned onToggle", () => {
    let open = false;
    const view = realtimePlannerTranscriptView({
      conversation: emptyCaptionConversation(),
      open,
      onToggle: () => {
        open = !open;
      },
    });

    expect(view.overlay.open).toBe(false);
    view.overlay.onToggle();
    expect(open).toBe(true);
  });

  it("commits the on-screen line once and never duplicates it on re-render", () => {
    let conversation = emptyCaptionConversation();
    conversation = applyCaptionLine(conversation, {
      speaker: "agent",
      text: "What did you ship?",
    });
    conversation = commitActiveCaption(conversation);
    // A repeated final frame (or a completion signal) must not append again.
    conversation = commitActiveCaption(conversation);

    expect(conversation.active).toBeNull();
    expect(conversation.committed).toEqual([
      { speaker: "agent", text: "What did you ship?" },
    ]);
    expect(
      realtimePlannerTranscriptView({
        conversation,
        open: true,
        onToggle: () => undefined,
      }).transcriptLines,
    ).toEqual([{ speaker: "AI Interviewer", text: "What did you ship?" }]);
  });

  it("shows an empty transcript until the first caption arrives", () => {
    const view = realtimePlannerTranscriptView({
      conversation: emptyCaptionConversation(),
      open: false,
      onToggle: () => undefined,
    });

    expect(view.transcriptLines).toEqual([]);
    expect(view.overlay.children).toBeUndefined();
  });
});

/**
 * The realtime interview room keeps an item-keyed caption store instead of an
 * append-only line list, so it shares the ordering/labelling half of the same
 * helper. One item id is one line even while its draft keeps changing.
 */
describe("realtime interview caption conversation", () => {
  it("orders the item store newest last and dedupes by frame id", () => {
    const captions = {
      question: { speaker: "agent" as const, text: "Tell me about yourself.", sequence: 1 },
      answer: { speaker: "candidate" as const, text: "I am a backend engineer.", sequence: 2 },
      followUp: { speaker: "agent" as const, text: "Why this role?", sequence: 3 },
    };

    expect(captionTranscriptLines(orderedCaptionLines(captions), "AI")).toEqual([
      { speaker: "AI", text: "Tell me about yourself." },
      { speaker: "You", text: "I am a backend engineer." },
      { speaker: "AI", text: "Why this role?" },
    ]);
    // The panels receive the two newest lines, not the whole conversation.
    expect(captionTranscriptLines(orderedCaptionLines(captions), "AI", 2)).toEqual([
      { speaker: "You", text: "I am a backend engineer." },
      { speaker: "AI", text: "Why this role?" },
    ]);
  });

  it("updates a streaming draft in place instead of stacking a new line", () => {
    const captions = {
      question: { speaker: "agent" as const, text: "Tell me about", sequence: 1 },
    };
    const revised = {
      ...captions,
      question: { speaker: "agent" as const, text: "Tell me about yourself.", sequence: 2 },
    };

    expect(orderedCaptionLines(revised)).toEqual([
      { speaker: "agent", text: "Tell me about yourself.", itemId: "question" },
    ]);
  });

  it("drops blank frames and stays empty before the first caption", () => {
    const captions = {
      blank: { speaker: "agent" as const, text: "   ", sequence: 1 },
    };

    expect(orderedCaptionLines(captions)).toEqual([]);
    expect(captionTranscriptLines(orderedCaptionLines(captions), "AI")).toEqual([]);
  });
});

/**
 * The interview room polls persisted turns while live captions arrive in the
 * item-keyed store. The overlay must keep the polled history and append only
 * the live turns the poll has not stored yet — never replace it.
 */
describe("interview overlay history reconciliation", () => {
  it("keeps persisted turns and appends only unstored live captions", () => {
    const persisted = [
      { speaker: "agent" as const, text: "Tell me about yourself." },
      { speaker: "candidate" as const, text: "I am a backend engineer." },
    ];
    const live = [
      ...persisted,
      { speaker: "agent" as const, text: "Why this role?" },
    ];

    expect(reconcileCaptionHistory(persisted, live)).toEqual([
      ...persisted,
      { speaker: "agent", text: "Why this role?" },
    ]);
  });

  it("keeps every persisted turn when a reload only has the newest caption", () => {
    const persisted = [
      { speaker: "agent" as const, text: "Tell me about yourself." },
      { speaker: "candidate" as const, text: "I am a backend engineer." },
      { speaker: "agent" as const, text: "Why this role?" },
    ];

    expect(
      reconcileCaptionHistory(persisted, [
        { speaker: "agent" as const, text: "Why this role?" },
      ]),
    ).toEqual(persisted);
  });

  it("appends a repeated phrase as a new turn instead of dropping it", () => {
    const persisted = [
      { speaker: "agent" as const, text: "Yes" },
      { speaker: "candidate" as const, text: "Yes" },
    ];

    expect(
      reconcileCaptionHistory(persisted, [
        ...persisted,
        { speaker: "agent" as const, text: "Yes" },
      ]),
    ).toEqual([...persisted, { speaker: "agent", text: "Yes" }]);
  });
});

/**
 * A retracted worker item must leave the conversation without committing its
 * draft, and an already-committed line for that item must disappear without
 * touching any other turn.
 */
describe("caption retraction", () => {
  it("clears the retracted active line instead of committing it", () => {
    const state: CaptionConversationState = {
      committed: [{ speaker: "candidate", text: "I led the migration.", itemId: "answer" }],
      active: { speaker: "agent", text: "Abandoned draft", itemId: "draft" },
    };

    const after = retractCaptionLine(state, "draft");

    expect(after.active).toBeNull();
    expect(after.committed).toEqual([
      { speaker: "candidate", text: "I led the migration.", itemId: "answer" },
    ]);
  });

  it("drops a committed line once and leaves the other turns intact", () => {
    let conversation = applyCaptionLine(emptyCaptionConversation(), {
      speaker: "agent",
      text: "Tell me about a project.",
      itemId: "question",
    });
    conversation = applyCaptionLine(conversation, {
      speaker: "candidate",
      text: "I led the checkout migration.",
      itemId: "answer",
    });

    expect(conversation.committed).toEqual([
      { speaker: "agent", text: "Tell me about a project.", itemId: "question" },
    ]);

    const after = retractCaptionLine(conversation, "question");

    expect(after.committed).toEqual([]);
    expect(after.active).toEqual({
      speaker: "candidate",
      text: "I led the checkout migration.",
      itemId: "answer",
    });
  });
});

/**
 * The worker's `completed` status arrives before it streams the closing line.
 * Committing on that poll would freeze a prefix ("Your interview") as its own
 * turn before the next delta completes it ("Your interview is ready").
 */
describe("closing caption completion", () => {
  it("does not commit on a completed poll, only on the final done signal", () => {
    expect(completedPollPlan("completed", "/dashboard/interview/session/ready")).toEqual({
      stopPolling: true,
      commitActiveLine: false,
      startFinishTimer: true,
    });
    expect(completedPollPlan("collecting", null)).toBeNull();

    let conversation = applyCaptionLine(emptyCaptionConversation(), {
      speaker: "agent",
      text: "Your interview",
    });
    // Simulate the completed poll: it must leave the prefix active.
    if (completedPollPlan("completed", "/ready")?.commitActiveLine) {
      conversation = commitActiveCaption(conversation);
    }
    expect(conversation.committed).toEqual([]);
    expect(conversation.active).toEqual({ speaker: "agent", text: "Your interview" });

    // The next delta completes the same turn, and the done packet commits once.
    conversation = applyCaptionLine(conversation, {
      speaker: "agent",
      text: "Your interview is ready",
    });
    conversation = commitActiveCaption(conversation);

    expect(conversation.committed).toEqual([
      { speaker: "agent", text: "Your interview is ready" },
    ]);
  });
});
