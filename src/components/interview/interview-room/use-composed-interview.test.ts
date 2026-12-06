import { describe, expect, it } from "vitest";
import {
  PENDING_ANSWER_FALLBACK_MS,
  belongsToSupersededVoiceAnswer,
  createCapturePostGateQueue,
  createLiveBridgeStreamIdentity,
  createTerminalAnswerSlots,
  decidePendingAnswerDeadline,
  supersededVoiceAnswerMarker,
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

  it("posts the answer the interviewer already heard when mute starts the drain", () => {
    const queue = createCapturePostGateQueue();
    const terminal = createTerminalAnswerSlots({
      issueSequence: () => 1,
      reserveGate: () => queue.reserve(),
    });
    // Mute reserves the drain's terminal slot and hands it the buffered speech
    // instead of clearing the caption: the answer is posted, not retracted.
    const slot = terminal.reserve(1);
    expect(terminal.claim(1)).toBe(slot);
    expect(terminal.offerText(slot, "I led the migration.")).toBe("owner");
    expect(terminal.beginPost(slot)).toBe("I led the migration.");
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

describe("drain POST ordering", () => {
  it("keeps every drain answer ahead of a typed answer that arrives mid-drain", async () => {
    const queue = createCapturePostGateQueue();
    const group = queue.reserveGroup();
    // A's terminal answer owns the drain's position.
    const answerA = group.place();
    // The candidate types while the drain is still delivering B. This reserves
    // a normal gate, but it must sit behind the whole drain, not just A.
    const typed = queue.reserve();
    // B's transcript arrives later in the same drain.
    const answerB = group.place();
    group.close();
    const order: string[] = [];
    const post = async (gate: typeof answerA, label: string) => {
      await gate.wait();
      order.push(label);
      gate.release();
    };
    await Promise.all([
      post(answerA, "A"),
      post(answerB, "B"),
      post(typed, "T"),
    ]);
    // A and B keep their answer order even though T reserved between them.
    expect(order).toEqual(["A", "B", "T"]);
  });

  it("releases later work when an unused drain answer is abandoned", async () => {
    const queue = createCapturePostGateQueue();
    const group = queue.reserveGroup();
    const unused = group.place();
    const typed = queue.reserve();
    const order: string[] = [];
    const typedPost = (async () => {
      await typed.wait();
      order.push("T");
      typed.release();
    })();
    // A silent capture is settled without a POST: its place is released.
    unused.release();
    group.close();
    await typedPost;
    expect(order).toEqual(["T"]);
  });

  it("does not let a typed answer overtake an earlier POST still in flight", async () => {
    const queue = createCapturePostGateQueue();
    // An earlier live answer owns a POST that has not settled yet.
    const earlier = queue.reserve();
    let finishEarlier!: () => void;
    const earlierResponse = new Promise<void>((resolve) => {
      finishEarlier = resolve;
    });
    const order: string[] = [];
    const earlierPost = (async () => {
      await earlier.wait();
      await earlierResponse;
      order.push("earlier");
      earlier.release();
    })();
    // Mic-off starts a drain that places one answer but delivers none: its
    // unused slot is released and the group closes while the earlier POST is
    // still in flight.
    const group = queue.reserveGroup();
    const unused = group.place();
    const typed = queue.reserve();
    const typedPost = (async () => {
      await typed.wait();
      order.push("typed");
      typed.release();
    })();
    unused.release();
    group.close();
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    // Closing the group must still wait for the predecessor POST.
    expect(order).toEqual([]);
    finishEarlier();
    await Promise.all([earlierPost, typedPost]);
    expect(order).toEqual(["earlier", "typed"]);
  });

  it("does not hold later work when a drain places no answers", async () => {
    const queue = createCapturePostGateQueue();
    const group = queue.reserveGroup();
    const typed = queue.reserve();
    group.close();
    await typed.wait();
    typed.release();
  });
});

describe("typed submit supersedes an open voice answer", () => {
  it("marks the current generation and stream when typed submit drops speech", () => {
    expect(supersededVoiceAnswerMarker({
      bufferedGeneration: 4,
      bufferedText: "half-spoken answer",
      currentGeneration: 4,
      streamId: "stream-1",
    })).toEqual({ generation: 4, streamId: "stream-1" });
  });

  it("does not mark when no speech is buffered", () => {
    expect(supersededVoiceAnswerMarker({
      bufferedGeneration: 4,
      bufferedText: "   ",
      currentGeneration: 4,
      streamId: "stream-1",
    })).toBeNull();
  });

  it("does not mark text left over from an older microphone generation", () => {
    // An older generation's answer belongs to its drain, not this mic session.
    expect(supersededVoiceAnswerMarker({
      bufferedGeneration: 3,
      bufferedText: "old answer",
      currentGeneration: 4,
      streamId: "stream-1",
    })).toBeNull();
  });

  it("rejects late segments until the decisive final disarms the marker", () => {
    let marker = supersededVoiceAnswerMarker({
      bufferedGeneration: 4,
      bufferedText: "superseded answer",
      currentGeneration: 4,
      streamId: "stream-1",
    });
    // transcript/holding for the superseded answer are rejected.
    expect(belongsToSupersededVoiceAnswer(marker, 4, "stream-1")).toBe(true);
    // A newer microphone generation is never affected.
    expect(belongsToSupersededVoiceAnswer(marker, 5, "stream-1")).toBe(false);
    // The decisive final for that answer disarms it.
    marker = null;
    expect(belongsToSupersededVoiceAnswer(marker, 4, "stream-1")).toBe(false);
  });

  it("accepts speech on a replacement stream after a reconnect", () => {
    const marker = supersededVoiceAnswerMarker({
      bufferedGeneration: 4,
      bufferedText: "superseded answer",
      currentGeneration: 4,
      streamId: "stream-1",
    });
    // The old stream's late segments stay rejected.
    expect(belongsToSupersededVoiceAnswer(marker, 4, "stream-1")).toBe(true);
    // A reconnect installs a new stream and never replays the old final: the
    // first answer on the replacement stream must not be silently dropped.
    expect(belongsToSupersededVoiceAnswer(marker, 4, "stream-2")).toBe(false);
  });

  it("rejects a trailing transcript after mic-off clears the shared stream ref", () => {
    const marker = supersededVoiceAnswerMarker({
      bufferedGeneration: 4,
      bufferedText: "superseded answer",
      currentGeneration: 4,
      streamId: "stream-1",
    });
    // The bridge captured its own identity when it became ready.
    const bridgeStream = createLiveBridgeStreamIdentity();
    bridgeStream.set("stream-1");
    // Mic-off finalize clears the room's shared stream ref before DELETE
    // returns, then the provider's trailing transcript arrives.
    let sharedStreamId: string | null = "stream-1";
    sharedStreamId = null;
    // Comparing against the shared ref misses the stream the marker was armed
    // on, which is what posted the discarded speech again.
    expect(belongsToSupersededVoiceAnswer(marker, 4, sharedStreamId)).toBe(false);
    // The emitting bridge still knows its stream, so the trailing transcript is
    // rejected instead of becoming another answer after the typed turn.
    expect(belongsToSupersededVoiceAnswer(marker, 4, bridgeStream.get())).toBe(true);
    // A genuine replacement stream on the same bridge is accepted.
    bridgeStream.set("stream-2");
    expect(belongsToSupersededVoiceAnswer(marker, 4, bridgeStream.get())).toBe(false);
  });
});
