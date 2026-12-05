import { describe, expect, it } from "vitest";
import {
  PENDING_ANSWER_FALLBACK_MS,
  createCapturePostGateQueue,
  createTerminalAnswerSlots,
  decidePendingAnswerDeadline,
} from "./use-composed-interview";

describe("decidePendingAnswerDeadline", () => {
  const quiet = {
    generation: 2,
    armedActivity: 7,
    currentActivity: 7,
    bufferedGeneration: 2,
    draining: false,
  };

  it("flushes a genuinely quiet window owned by the same generation", () => {
    expect(decidePendingAnswerDeadline(quiet)).toBe("flush");
  });

  it("re-arms while speech keeps arriving instead of cutting the answer", () => {
    // A partial/final was recognised after the deadline was armed: the server
    // gate is still holding the answer open, so a fixed deadline is wrong.
    expect(decidePendingAnswerDeadline({ ...quiet, currentActivity: 8 })).toBe("rearm");
  });

  it("drops a deadline that belongs to a draining bridge", () => {
    // Mic-off hands the buffered answer to the drain, which owns the POST.
    expect(decidePendingAnswerDeadline({ ...quiet, draining: true })).toBe("drop");
  });

  it("drops a deadline armed for a superseded mic generation", () => {
    // Generation 1's deadline must not flush generation 2's buffered answer.
    expect(decidePendingAnswerDeadline({ ...quiet, bufferedGeneration: 3 })).toBe("drop");
  });

  it("waits longer than the server's 10 s decision deadline", () => {
    // The server resolves a gate decision within DECISION_TIMEOUT_MS (10 000 ms)
    // and then emits `final` or `holding`; the safety net must not beat it.
    expect(PENDING_ANSWER_FALLBACK_MS).toBeGreaterThan(10_000);
  });
});

describe("drain terminal answer", () => {
  it("merges the trailing provider transcript before the single POST", () => {
    const queue = createCapturePostGateQueue();
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => 1,
      reserveGate: () => queue.reserve(),
    });
    // The drain reserves the slot and the buffered answer claims it without
    // posting; the provider's trailing transcript arrives while it waits.
    const slot = terminal.reserve(1);
    expect(terminal.claim(1)).toBe(slot);
    expect(terminal.offerText(slot, "first part")).toBe("owner");
    expect(terminal.offerText(slot, "second part")).toBe("merged");
    // One POST carries both fragments, so the tail is not dropped.
    expect(terminal.beginPost(slot)).toBe("first part second part");
    // After dispatch a late final is ignored instead of answering twice.
    expect(terminal.offerText(slot, "late tail")).toBe("ignored");
  });
});
