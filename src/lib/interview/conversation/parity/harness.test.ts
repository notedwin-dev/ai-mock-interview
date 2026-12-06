import { describe, expect, it } from "vitest";
import type { ConversationEvent } from "../contract";
import {
  INTERVIEWER_CLOSING,
  PLANNER_READY_LINE,
  interviewerScript,
  plannerScript,
} from "../script";
import {
  assertSameBehaviour,
  createScriptedAdapter,
  runConversation,
  type AllowedDifferences,
  type TimelineStep,
} from "./harness";

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

function openingStep(): TimelineStep {
  return {
    type: "event",
    event: { type: "opening", text: "Welcome. Let us begin." },
  };
}

function readyStep(): TimelineStep {
  return { type: "event", event: { type: "status", status: "ready" } };
}

/**
 * One successful conversation: the interviewer opens and speaks, the candidate
 * answers with a partial and a final caption, muting submits it, the
 * interviewer replies and the call is ready to finish.
 */
function baseTimeline(): TimelineStep[] {
  return [
    readyStep(),
    openingStep(),
    { type: "event", event: { type: "speaking", speaking: true } },
    { type: "event", event: { type: "speaking", speaking: false } },
    { type: "mic", on: true },
    {
      type: "event",
      event: {
        type: "caption",
        speaker: "candidate",
        text: "I led",
        itemId: "answer-1",
        final: false,
      },
    },
    {
      type: "event",
      event: {
        type: "caption",
        speaker: "candidate",
        text: "I led the migration.",
        itemId: "answer-1",
        final: true,
      },
    },
    { type: "mute" },
    { type: "event", event: { type: "status", status: "thinking" } },
    {
      type: "event",
      event: {
        type: "reply",
        text: "Thanks. Here is the next question.",
        itemId: "question-2",
      },
    },
    { type: "event", event: { type: "readyToFinish" } },
  ];
}

function planner(complete: () => Promise<void>) {
  return plannerScript({ candidateName: "Ada", complete });
}

function interviewer(complete: () => Promise<void>) {
  return interviewerScript({
    jobRole: "Engineer",
    evaluationMode: "standard",
    complete,
  });
}

/* -------------------------------------------------------------------------- */
/* Scripted adapter                                                            */
/* -------------------------------------------------------------------------- */

describe("createScriptedAdapter", () => {
  it("records start input and finish closing exactly as the contract passed them", async () => {
    const adapter = createScriptedAdapter(
      [{ type: "opening", text: "Hello" }],
      { kind: "planner" },
    );
    const input = {
      candidateName: "Ada",
      greeting: "Hello Ada",
      asksReady: false,
    };

    await adapter.start(input);
    expect(adapter.emitNext()).toEqual({ type: "opening", text: "Hello" });
    await adapter.setMic(true);
    await adapter.commitTurn("typed answer", "typed");
    await adapter.finish("Goodbye");

    expect(adapter.kind).toBe("planner");
    expect(adapter.calls).toEqual([
      { step: "start", input },
      { step: "setMic", on: true },
      { step: "commitTurn", text: "typed answer", source: "typed" },
      { step: "finish", closing: "Goodbye" },
    ]);
  });

  it("flushes a spoken buffer once, including a partial caption", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "caption",
        speaker: "candidate",
        text: "half an answer",
        itemId: "answer-9",
        final: false,
      },
    ]);
    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));

    expect(adapter.emitNext()?.type).toBe("caption");
    await adapter.flushSpoken();
    await adapter.flushSpoken();

    const commits = seen.filter(
      (event): event is Extract<ConversationEvent, { type: "turnCommitted" }> =>
        event.type === "turnCommitted",
    );
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({
      text: "half an answer",
      source: "voice",
      id: "answer-9",
    });
    expect(adapter.calls.filter((call) => call.step === "flushSpoken")).toHaveLength(2);
  });

  it("does nothing on an empty flush", async () => {
    const adapter = createScriptedAdapter([]);
    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));

    await adapter.flushSpoken();

    expect(seen).toEqual([]);
  });

  it("records a failing step and rejects it without emitting done", async () => {
    const adapter = createScriptedAdapter([], { fail: "finish" });
    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));

    await expect(adapter.finish("Goodbye")).rejects.toThrow(
      "scripted finish failed",
    );

    expect(adapter.calls).toEqual([{ step: "finish", closing: "Goodbye" }]);
    expect(seen).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Parity                                                                      */
/* -------------------------------------------------------------------------- */

describe("runConversation parity", () => {
  it("gives the planner and the interviewer the same snapshot apart from the closing", async () => {
    let plannerSaves = 0;
    let interviewerSaves = 0;

    const plannerSnapshot = await runConversation(
      planner(async () => {
        plannerSaves += 1;
      }),
      baseTimeline(),
    );
    const interviewerSnapshot = await runConversation(
      interviewer(async () => {
        interviewerSaves += 1;
      }),
      baseTimeline(),
    );

    expect(plannerSaves).toBe(1);
    expect(interviewerSaves).toBe(1);
    expect(plannerSnapshot.done).toBe(true);
    expect(interviewerSnapshot.done).toBe(true);
    expect(plannerSnapshot.closing).toBe(PLANNER_READY_LINE);
    expect(interviewerSnapshot.closing).toBe(INTERVIEWER_CLOSING);
    expect(plannerSnapshot.closing).not.toBe(interviewerSnapshot.closing);

    // Without the explicit allowance the closing difference is a failure.
    expect(() =>
      assertSameBehaviour(plannerSnapshot, interviewerSnapshot),
    ).toThrow(/closing/);

    assertSameBehaviour(plannerSnapshot, interviewerSnapshot, {
      allow: { closing: true },
    });
  });

  it("never records a candidate line before the interviewer opens", async () => {
    const plannerSnapshot = await runConversation(
      planner(async () => undefined),
      baseTimeline(),
    );
    const interviewerSnapshot = await runConversation(
      interviewer(async () => undefined),
      baseTimeline(),
    );

    for (const snapshot of [plannerSnapshot, interviewerSnapshot]) {
      expect(snapshot.candidateBeforeOpening).toBe(false);
      expect(snapshot.transcript[0]).toMatch(/^AI Interviewer: /);
    }
  });

  it("keeps a partial caption in place and commits the final words on mute once", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      { type: "mic", on: true },
      {
        type: "event",
        event: {
          type: "caption",
          speaker: "candidate",
          text: "So I",
          itemId: "answer-7",
          final: false,
        },
      },
      {
        type: "event",
        event: {
          type: "caption",
          speaker: "candidate",
          text: "So I led the migration.",
          itemId: "answer-7",
          final: true,
        },
      },
      { type: "mute" },
    ]);

    expect(snapshot.committedTurns).toEqual([
      {
        text: "So I led the migration.",
        source: "voice",
        id: "answer-7",
      },
    ]);
    const candidateLines = snapshot.transcript.filter((line) =>
      line.startsWith("You: "),
    );
    expect(candidateLines).toEqual(["You: So I led the migration."]);
    expect(snapshot.errors).toEqual([]);
  });

  it("commits nothing when muting with an empty buffer", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      { type: "mic", on: true },
      { type: "mute" },
    ]);

    expect(snapshot.committedTurns).toEqual([]);
    expect(snapshot.errors).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Half-duplex                                                                 */
/* -------------------------------------------------------------------------- */

describe("half-duplex", () => {
  it("commits no candidate turn while the interviewer is speaking", async () => {
    const snapshot = await runConversation(
      planner(async () => undefined),
      baseTimeline(),
    );

    expect(snapshot.halfDuplexViolations).toEqual([]);
  });

  it("flags a commit that a scripted timeline delivers while speaking", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      { type: "event", event: { type: "status", status: "listening" } },
      openingStep(),
      {
        type: "event",
        event: {
          type: "caption",
          speaker: "candidate",
          text: "I was mid answer.",
          itemId: "answer-3",
          final: true,
        },
      },
      { type: "event", event: { type: "speaking", speaking: true } },
      { type: "mute" },
    ]);

    expect(snapshot.halfDuplexViolations).toHaveLength(1);
    expect(snapshot.halfDuplexViolations[0]).toContain("I was mid answer.");
  });
});

/* -------------------------------------------------------------------------- */
/* Commit identity                                                             */
/* -------------------------------------------------------------------------- */

describe("commit identity", () => {
  it("drops a replayed turn id but keeps two Yes answers with distinct ids", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      {
        type: "event",
        event: { type: "turnCommitted", text: "Yes", source: "voice", id: "y1" },
      },
      {
        type: "event",
        event: { type: "turnCommitted", text: "Yes", source: "voice", id: "y1" },
      },
      {
        type: "event",
        event: { type: "turnCommitted", text: "Yes", source: "voice", id: "y2" },
      },
    ]);

    expect(snapshot.committedTurns).toEqual([
      { text: "Yes", source: "voice", id: "y1" },
      { text: "Yes", source: "voice", id: "y2" },
    ]);
  });

  it("keeps typed and voice answers in capture order", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      {
        type: "event",
        event: {
          type: "caption",
          speaker: "candidate",
          text: "spoken answer",
          itemId: "v1",
          final: true,
        },
      },
      { type: "typed", text: "typed answer" },
      {
        type: "event",
        event: {
          type: "turnCommitted",
          text: "spoken answer",
          source: "voice",
          id: "v1",
        },
      },
      {
        type: "event",
        event: {
          type: "turnCommitted",
          text: "typed answer",
          source: "typed",
          id: "t1",
        },
      },
    ]);

    expect(snapshot.committedTurns.map((turn) => turn.text)).toEqual([
      "spoken answer",
      "typed answer",
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* Completion failures                                                         */
/* -------------------------------------------------------------------------- */

describe("completion", () => {
  it("surfaces a failed finish as an error and never claims done", async () => {
    let saves = 0;
    const snapshot = await runConversation(
      planner(async () => {
        saves += 1;
      }),
      [readyStep(), openingStep(), { type: "event", event: { type: "readyToFinish" } }],
      { fail: "finish" },
    );

    expect(saves).toBe(1);
    expect(snapshot.done).toBe(false);
    expect(snapshot.statuses).toContain("error");
    expect(snapshot.errors).toHaveLength(1);
    expect(snapshot.errors[0]).toContain("scripted finish failed");
    // The sentence was still the one handed to finish; it just was not spoken.
    expect(snapshot.closing).toBe(PLANNER_READY_LINE);
  });

  it("never closes when the save fails", async () => {
    const snapshot = await runConversation(
      planner(async () => {
        throw new Error("save failed");
      }),
      [readyStep(), openingStep(), { type: "event", event: { type: "readyToFinish" } }],
    );

    expect(snapshot.done).toBe(false);
    expect(snapshot.closing).toBeNull();
    expect(snapshot.errors).toHaveLength(1);
    expect(snapshot.errors[0]).toBe("save failed");
    expect(snapshot.statuses).toContain("error");
  });
});

/* -------------------------------------------------------------------------- */
/* Allowed differences                                                         */
/* -------------------------------------------------------------------------- */

describe("assertSameBehaviour", () => {
  it("refuses an unknown allowed-difference key instead of waiving silently", async () => {
    const plannerSnapshot = await runConversation(
      planner(async () => undefined),
      baseTimeline(),
    );
    const interviewerSnapshot = await runConversation(
      interviewer(async () => undefined),
      baseTimeline(),
    );

    expect(() =>
      assertSameBehaviour(plannerSnapshot, interviewerSnapshot, {
        allow: { mistyped: true } as unknown as AllowedDifferences,
      }),
    ).toThrow(/Unknown allowed difference/);
  });

  it("passes identical snapshots with no allowances", async () => {
    const first = await runConversation(
      planner(async () => undefined),
      baseTimeline(),
    );
    const second = await runConversation(
      planner(async () => undefined),
      baseTimeline(),
    );

    assertSameBehaviour(first, second);
  });
});
