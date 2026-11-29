import { describe, expect, it } from "vitest";
import { capturedTurnResult, createTurnOrderQueue, submittedTurnResult } from "./InterviewRoom";

/**
 * Hermetic regression tests for the ordered-turn queue used by typed, batch
 * and live answers. No DOM, network or database is involved: the component's
 * consumer starts at the first issued sequence (1), not at 0.
 */
describe("InterviewRoom turn ordering", () => {
  it("applies a successful first typed reply", () => {
    const applied: string[] = [];
    const queue = createTurnOrderQueue<string>((value) => {
      if (value) applied.push(value);
    });

    const sequence = queue.issue();
    expect(sequence).toBe(1);
    queue.settle(sequence, "first reply");

    expect(applied).toEqual(["first reply"]);
  });

  it("advances past a failed first slot so the next reply is applied", () => {
    const applied: string[] = [];
    const queue = createTurnOrderQueue<string>((value) => {
      if (value) applied.push(value);
    });

    queue.settle(queue.issue(), null); // failed first slot settles as a no-op
    expect(applied).toEqual([]);

    queue.settle(queue.issue(), "second reply");
    expect(applied).toEqual(["second reply"]);
  });

  it("applies results in capture order even when a later reply settles first", () => {
    const applied: string[] = [];
    const queue = createTurnOrderQueue<string>((value) => {
      if (value) applied.push(value);
    });

    const first = queue.issue();
    const second = queue.issue();
    queue.settle(second, "second reply");
    expect(applied).toEqual([]);
    queue.settle(first, "first reply");

    expect(applied).toEqual(["first reply", "second reply"]);
  });
});

/**
 * A response that reached the turn POST belongs to the room, not to the mic
 * session that captured it. Restarting the mic must not discard it — including
 * an endCall reply — while a capture rejected before its POST stays scoped to
 * its own generation.
 */
describe("InterviewRoom submitted-result generation", () => {
  it("clears the generation of a submitted result but keeps a pre-POST capture scoped", () => {
    expect(submittedTurnResult("reply")).toEqual({ generation: null, body: "reply" });
    expect(capturedTurnResult(4, "capture")).toEqual({ generation: 4, body: "capture" });
  });

  it("applies a submitted reply after a mic restart and skips a stale pre-POST capture", () => {
    let generation = 1;
    const applied: string[] = [];
    const queue = createTurnOrderQueue<{ generation: number | null; body: string | null }>((next) => {
      if (!next || !next.body || (next.generation !== null && next.generation !== generation)) return;
      applied.push(next.body);
    });

    // Posted under generation 1, applied after the mic restarted as generation 2.
    queue.settle(1, submittedTurnResult("reply from old mic"));
    generation = 2;
    expect(applied).toEqual(["reply from old mic"]);

    // A capture rejected before its POST cannot pollute the newer mic session,
    // but its slot still advances so later results are not stranded.
    queue.settle(2, capturedTurnResult(1, "stale capture"));
    expect(applied).toEqual(["reply from old mic"]);

    queue.settle(3, submittedTurnResult("reply from new mic"));
    expect(applied).toEqual(["reply from old mic", "reply from new mic"]);
  });
});
