import { describe, expect, it } from "vitest";
import {
  PENDING_ANSWER_FALLBACK_MS,
  belongsToSupersededVoiceAnswer,
  createCapturePostGateQueue,
  createTerminalAnswerSlots,
  decidePendingAnswerDeadline,
  supersededVoiceAnswerGeneration,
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

  it("keeps a later completed answer out of an earlier unposted slot", () => {
    const queue = createCapturePostGateQueue();
    let sequence = 0;
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => (sequence += 1),
      reserveGate: () => queue.reserve(),
    });
    // Mic-off happens after transcript A but before its decisive boundary: the
    // drain moves A into the terminal slot without posting yet.
    const answerA = terminal.reserve(1);
    expect(terminal.claim(1)).toBe(answerA);
    expect(terminal.offerText(answerA, "answer A")).toBe("owner");
    // The decisive boundary for A arrives while the bridge is draining.
    terminal.closeAnswer(1);
    // Server commits B during the same drain. B is a separate answer and must
    // not be merged into A's still-unposted text.
    const answerB = terminal.claim(1);
    expect(answerB).not.toBe(answerA);
    expect(answerB.sequence).toBeGreaterThan(answerA.sequence);
    expect(terminal.offerText(answerB, "answer B")).toBe("owner");
    // Fragments of B still merge until B's own boundary, so no tail is lost.
    expect(terminal.offerText(answerB, "tail B")).toBe("merged");
    expect(terminal.beginPost(answerA)).toBe("answer A");
    expect(terminal.beginPost(answerB)).toBe("answer B tail B");
  });

  it("merges fragments until the decisive boundary closes the answer", () => {
    const queue = createCapturePostGateQueue();
    let sequence = 0;
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => (sequence += 1),
      reserveGate: () => queue.reserve(),
    });
    const slot = terminal.claim(2);
    expect(terminal.offerText(slot, "first")).toBe("owner");
    expect(terminal.offerText(slot, "second")).toBe("merged");
    // Without a decisive boundary the same answer keeps its single slot.
    expect(terminal.claim(2)).toBe(slot);
    terminal.closeAnswer(2);
    expect(terminal.claim(2)).not.toBe(slot);
  });

  it("ignores a replay before the boundary and starts anew after it", () => {
    const queue = createCapturePostGateQueue();
    let sequence = 0;
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => (sequence += 1),
      reserveGate: () => queue.reserve(),
    });
    const slot = terminal.claim(3);
    expect(terminal.offerText(slot, "committed answer")).toBe("owner");
    expect(terminal.beginPost(slot)).toBe("committed answer");
    // A duplicate transcript for the already-posted answer is ignored.
    expect(terminal.offerText(slot, "committed answer")).toBe("ignored");
    // The boundary was already delivered for this answer: later speech is a
    // new answer, not a duplicate of the posted one.
    terminal.closeAnswer(3);
    const next = terminal.claim(3);
    expect(next).not.toBe(slot);
    expect(terminal.offerText(next, "next answer")).toBe("owner");
  });
});

describe("typed submit supersedes an open voice answer", () => {
  it("marks the current generation when typed submit drops buffered speech", () => {
    expect(supersededVoiceAnswerGeneration({
      bufferedGeneration: 4,
      bufferedText: "half-spoken answer",
      currentGeneration: 4,
    })).toBe(4);
  });

  it("does not mark when no speech is buffered", () => {
    expect(supersededVoiceAnswerGeneration({
      bufferedGeneration: 4,
      bufferedText: "   ",
      currentGeneration: 4,
    })).toBeNull();
  });

  it("does not mark text left over from an older microphone generation", () => {
    // An older generation's answer belongs to its drain, not this mic session.
    expect(supersededVoiceAnswerGeneration({
      bufferedGeneration: 3,
      bufferedText: "old answer",
      currentGeneration: 4,
    })).toBeNull();
  });

  it("rejects late segments until the decisive final disarms the marker", () => {
    let marker: number | null = 4;
    // transcript/holding for the superseded answer are rejected.
    expect(belongsToSupersededVoiceAnswer(marker, 4)).toBe(true);
    // A newer microphone generation is never affected.
    expect(belongsToSupersededVoiceAnswer(marker, 5)).toBe(false);
    // The decisive final for that answer disarms it.
    marker = null;
    expect(belongsToSupersededVoiceAnswer(marker, 4)).toBe(false);
  });
});
