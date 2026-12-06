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
  assertSameLiveBehaviour,
  createScriptedAdapter,
  runComposedConversation,
  runConversation,
  runRealtimeConversation,
  type AllowedDifferences,
  type LiveScenario,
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

/**
 * One provider-neutral conversation both real adapters can be driven through.
 *
 * The opening and replies are the same words on both surfaces, and the steps
 * are the same gestures in the same order, so any snapshot difference is the
 * adapter's, not the scenario's.
 */
function liveScenario(script: {
  greeting(candidateName: string | null): string;
}): LiveScenario {
  return {
    opening: [
      script.greeting("Ada"),
      "Tell me about a migration you led.",
    ],
    replies: [
      { text: "Thanks. What did you learn from it?" },
      { text: "One last question: why did it matter?" },
    ],
    steps: [
      { type: "mic", on: true },
      {
        type: "candidate",
        turn: { text: "I led", itemId: "answer-1", final: false },
      },
      {
        type: "candidate",
        turn: {
          text: "I led the migration.",
          itemId: "answer-1",
          final: true,
        },
      },
      { type: "mute" },
      { type: "typed", text: "It cut deploys to five minutes." },
      { type: "done" },
    ],
  };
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

  it("records stopCapture and discardSpoken without submitting", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "caption",
        speaker: "candidate",
        text: "replaced answer",
        itemId: "answer-3",
        final: true,
      },
    ]);
    adapter.emitNext();

    await adapter.stopCapture();
    await adapter.discardSpoken();

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    // The discarding mute drops the current words; it never posts them.
    expect(seen).toEqual([]);
    expect(adapter.calls.map((call) => call.step)).toEqual([
      "stopCapture",
      "discardSpoken",
      "flushSpoken",
    ]);
  });

  it("clears voice words superseded by a successful typed submit", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "caption",
        speaker: "candidate",
        text: "spoken answer",
        itemId: "answer-1",
        final: true,
      },
    ]);
    adapter.emitNext();

    await adapter.commitTurn("typed answer", "typed");

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    expect(seen).toEqual([]);
  });

  it("keeps voice words when the typed submit fails", async () => {
    const adapter = createScriptedAdapter(
      [
        {
          type: "caption",
          speaker: "candidate",
          text: "spoken answer",
          itemId: "answer-1",
          final: true,
        },
      ],
      { fail: "commitTurn" },
    );
    adapter.emitNext();

    await expect(adapter.commitTurn("typed answer", "typed")).rejects.toThrow(
      "scripted commitTurn failed",
    );

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    expect(seen).toEqual([
      {
        type: "turnCommitted",
        text: "spoken answer",
        source: "voice",
        id: "answer-1",
      },
    ]);
  });

  it("clears the buffer when a retraction names its item", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "caption",
        speaker: "candidate",
        text: "spoken answer",
        itemId: "answer-1",
        final: false,
      },
    ]);
    adapter.emitNext();
    adapter.emit({
      type: "retract",
      speaker: "candidate",
      itemId: "answer-1",
    });

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    expect(seen).toEqual([]);
  });

  it("keeps the buffer when a retraction names a different item", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "caption",
        speaker: "candidate",
        text: "spoken answer",
        itemId: "answer-1",
        final: false,
      },
    ]);
    adapter.emitNext();
    adapter.emit({
      type: "retract",
      speaker: "candidate",
      itemId: "answer-2",
    });

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    expect(seen).toEqual([
      {
        type: "turnCommitted",
        text: "spoken answer",
        source: "voice",
        id: "answer-1",
      },
    ]);
  });

  it("does not let a replayed commit clear a newer answer with the same words", async () => {
    const adapter = createScriptedAdapter([
      {
        type: "turnCommitted",
        text: "Yes",
        source: "voice",
        id: "answer-1",
      },
      {
        type: "caption",
        speaker: "candidate",
        text: "Yes",
        itemId: "answer-2",
        final: true,
      },
    ]);
    adapter.emitNext();
    adapter.emitNext();

    // Replay the earlier commit. The same words belong to answer-2 now, so the
    // older identity must not clear it.
    adapter.emit({
      type: "turnCommitted",
      text: "Yes",
      source: "voice",
      id: "answer-1",
    });

    const seen: ConversationEvent[] = [];
    adapter.subscribe((event) => seen.push(event));
    await adapter.flushSpoken();

    expect(seen).toEqual([
      {
        type: "turnCommitted",
        text: "Yes",
        source: "voice",
        id: "answer-2",
      },
    ]);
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

  it("lets a typed answer supersede buffered voice words", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      { type: "mic", on: true },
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
          text: "typed answer",
          source: "typed",
          id: "t1",
        },
      },
      { type: "mute" },
    ]);

    expect(snapshot.committedTurns).toEqual([
      { text: "typed answer", source: "typed", id: "t1" },
    ]);
    expect(snapshot.errors).toEqual([]);
  });

  it("keeps a voice turn that committed before the typed answer", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      { type: "mic", on: true },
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
      {
        type: "event",
        event: {
          type: "turnCommitted",
          text: "spoken answer",
          source: "voice",
          id: "v1",
        },
      },
      { type: "typed", text: "typed answer" },
      {
        type: "event",
        event: {
          type: "turnCommitted",
          text: "typed answer",
          source: "typed",
          id: "t1",
        },
      },
      { type: "mute" },
    ]);

    expect(snapshot.committedTurns).toEqual([
      { text: "spoken answer", source: "voice", id: "v1" },
      { text: "typed answer", source: "typed", id: "t1" },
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

  it("never reports done when the provider sends done after a failed finish", async () => {
    const snapshot = await runConversation(
      planner(async () => undefined),
      [
        readyStep(),
        openingStep(),
        { type: "event", event: { type: "readyToFinish" } },
        { type: "event", event: { type: "done" } },
      ],
      { fail: "finish" },
    );

    expect(snapshot.done).toBe(false);
    expect(snapshot.statuses).not.toContain("done");
    expect(snapshot.errors[0]).toContain("scripted finish failed");
  });

  it("never reports done when the provider sends done after a failed save", async () => {
    const snapshot = await runConversation(
      planner(async () => {
        throw new Error("save failed");
      }),
      [
        readyStep(),
        openingStep(),
        { type: "event", event: { type: "readyToFinish" } },
        { type: "event", event: { type: "done" } },
      ],
    );

    expect(snapshot.done).toBe(false);
    expect(snapshot.statuses).not.toContain("done");
    expect(snapshot.closing).toBeNull();
    expect(snapshot.errors[0]).toBe("save failed");
  });

  it("reports finishing before done when the provider reports done first", async () => {
    const snapshot = await runConversation(planner(async () => undefined), [
      readyStep(),
      openingStep(),
      { type: "event", event: { type: "done" } },
    ]);

    const finishingAt = snapshot.statuses.indexOf("finishing");
    const doneAt = snapshot.statuses.indexOf("done");
    expect(finishingAt).toBeGreaterThanOrEqual(0);
    expect(doneAt).toBeGreaterThan(finishingAt);
    expect(snapshot.done).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Real adapter parity                                                         */
/* -------------------------------------------------------------------------- */

describe("real adapter parity", () => {
  it("drives the composed and realtime planner adapters through one conversation", async () => {
    const script = planner(async () => undefined);
    const scenario = liveScenario(script);
    const composed = await runComposedConversation(script, scenario);
    const realtime = await runRealtimeConversation(script, scenario);

    expect(composed.done).toBe(true);
    expect(realtime.done).toBe(true);
    expect(composed.closing).toBe(PLANNER_READY_LINE);
    expect(realtime.closing).toBe(PLANNER_READY_LINE);
    expect(composed.committedTurns).toEqual([
      {
        text: "I led the migration.",
        source: "voice",
        id: expect.any(String),
      },
      {
        text: "It cut deploys to five minutes.",
        source: "typed",
        id: expect.any(String),
      },
    ]);
    expect(
      composed.transcript.filter((line) => line.startsWith("You: ")),
    ).toEqual(["You: I led the migration."]);

    assertSameLiveBehaviour(composed, realtime);
  });

  it("drives the composed and realtime interviewer adapters through one conversation", async () => {
    const script = interviewer(async () => undefined);
    const scenario = liveScenario(script);
    const composed = await runComposedConversation(script, scenario);
    const realtime = await runRealtimeConversation(script, scenario);

    expect(composed.done).toBe(true);
    expect(realtime.done).toBe(true);
    expect(composed.closing).toBe(INTERVIEWER_CLOSING);
    expect(realtime.closing).toBe(INTERVIEWER_CLOSING);
    expect(realtime.transcript[0]).toMatch(/^AI Interviewer: /);

    assertSameLiveBehaviour(composed, realtime);
  });

  it("keeps two genuine voice answers with the same words", async () => {
    const script = planner(async () => undefined);
    const scenario: LiveScenario = {
      opening: [script.greeting("Ada"), "Tell me about a time you disagreed."],
      replies: [
        { text: "What did you do next?" },
        { text: "How did it end?" },
      ],
      steps: [
        { type: "mic", on: true },
        {
          type: "candidate",
          turn: { text: "Yes", itemId: "yes-1", final: true },
        },
        { type: "mute" },
        { type: "mic", on: true },
        {
          type: "candidate",
          turn: { text: "Yes", itemId: "yes-2", final: true },
        },
        { type: "mute" },
        { type: "done" },
      ],
    };

    const composed = await runComposedConversation(script, scenario);
    const realtime = await runRealtimeConversation(script, scenario);

    for (const snapshot of [composed, realtime]) {
      expect(snapshot.committedTurns.map((turn) => turn.text)).toEqual([
        "Yes",
        "Yes",
      ]);
      expect(snapshot.transcript.filter((line) => line === "You: Yes")).toHaveLength(2);
    }
    assertSameLiveBehaviour(composed, realtime);
  });

  it("fails loudly when an observable difference remains", async () => {
    const script = planner(async () => undefined);
    const scenario = liveScenario(script);
    const composed = await runComposedConversation(script, scenario);
    const realtime = await runRealtimeConversation(script, scenario);

    expect(() =>
      assertSameLiveBehaviour(composed, { ...realtime, done: false }),
    ).toThrow(/Real adapter parity failed[\s\S]*done/);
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
