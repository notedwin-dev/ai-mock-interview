import { describe, expect, it } from "vitest";
import { createTurnOrderQueue } from "./InterviewRoom";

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
