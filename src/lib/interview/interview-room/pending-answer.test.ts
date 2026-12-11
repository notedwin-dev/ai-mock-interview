import { describe, expect, it } from "vitest";
import {
  appendPendingSegment,
  EMPTY_PENDING_ANSWER,
  takePendingAnswer,
  type PendingAnswer,
} from "@/lib/interview/interview-room/pending-answer";

describe("pending answer buffer", () => {
  it("joins the provider segments of one answer in arrival order", () => {
    let pending: PendingAnswer = EMPTY_PENDING_ANSWER;
    pending = appendPendingSegment(pending, 3, "I led the migration");
    pending = appendPendingSegment(pending, 3, "of our billing service.");
    expect(pending).toEqual({ generation: 3, text: "I led the migration of our billing service." });
  });

  it("ignores a replayed segment and blank text", () => {
    const once = appendPendingSegment(EMPTY_PENDING_ANSWER, 1, "Frontend engineer.", "final-1");
    expect(appendPendingSegment(once, 1, "Frontend engineer.", "final-1")).toBe(once);
    expect(appendPendingSegment(once, 1, "   ", "final-2")).toBe(once);
  });

  it("keeps two identical answers from different provider boundaries", () => {
    let pending: PendingAnswer = EMPTY_PENDING_ANSWER;
    pending = appendPendingSegment(pending, 7, "Yes");
    pending = appendPendingSegment(pending, 7, "Yes");
    expect(pending.text).toBe("Yes Yes");
    // The merged answer is handed over in speaking order.
    expect(takePendingAnswer(pending, 7).text).toBe("Yes Yes");
  });

  it("drops the previous answer when the microphone generation changes", () => {
    const previous = appendPendingSegment(EMPTY_PENDING_ANSWER, 1, "Mixed interview.");
    expect(appendPendingSegment(previous, 2, "Junior.")).toEqual({
      generation: 2,
      text: "Junior.",
    });
  });

  it("hands over the buffered answer once", () => {
    const pending = appendPendingSegment(EMPTY_PENDING_ANSWER, 4, "Basic HTML.");
    const first = takePendingAnswer(pending, 4);
    expect(first.text).toBe("Basic HTML.");
    expect(first.pending).toEqual(EMPTY_PENDING_ANSWER);
    expect(takePendingAnswer(first.pending, 4).text).toBe("");
  });

  it("does not hand over another generation's answer", () => {
    const pending = appendPendingSegment(EMPTY_PENDING_ANSWER, 1, "Mixed interview.");
    const taken = takePendingAnswer(pending, 2);
    expect(taken.text).toBe("");
    expect(taken.pending).toBe(pending);
  });
});
