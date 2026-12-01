import { describe, expect, it } from "vitest";
import {
  abandonAcquiredStream,
  capturedTurnResult,
  createTurnOrderQueue,
  submittedTurnResult,
  type TurnResult,
} from "./InterviewRoom";

/** A reply with the fields the room's ordered consumer actually gates on. */
type TestBody = { label: string; endCall?: boolean };

/**
 * Hermetic model of the room's ordered consumer. Capture sequences are 1-based;
 * a null generation is room-lifetime state (typed, retried or already submitted)
 * that survives a mic restart, while a numbered generation is scoped to one
 * recording session. The room-lifetime guard covers both `ended` and unmount.
 */
function createRoomQueue() {
  const generation = { current: 1 };
  const mounted = { current: true };
  const ended = { current: false };
  const applied: TestBody[] = [];
  const queue = createTurnOrderQueue<TurnResult<TestBody>>((next) => {
    if (!next?.body || ended.current || !mounted.current) return;
    if (next.generation !== null && next.generation !== generation.current) return;
    applied.push(next.body);
  });
  return { queue, applied, generation, mounted, ended };
}

/** PR #14 review: post-await intent must never leave an unstoppable relay. */
describe("InterviewRoom acquired-stream guards", () => {
  it("abandons a stream when a mute landed while getUserMedia was pending", () => {
    expect(abandonAcquiredStream({ muted: true, bridge: null })).toBe(true);
  });

  it("abandons a stream when the opening bridge was cancelled by mic-off", () => {
    expect(abandonAcquiredStream({ bridge: "cancelled" })).toBe(true);
    expect(abandonAcquiredStream({ muted: false, bridge: "cancelled" })).toBe(true);
  });

  it("keeps normal startup, bridge failure and an opened bridge's drain path", () => {
    expect(abandonAcquiredStream({ muted: false, bridge: null })).toBe(false);
    // A failed bridge keeps its notice; a later mute on an opened bridge is
    // finalized after queued PCM drains, so neither is abandoned here.
    expect(abandonAcquiredStream({ bridge: "failed" })).toBe(false);
    expect(abandonAcquiredStream({ bridge: "opened" })).toBe(false);
  });
});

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
 * its own generation. A room that has closed or unmounted still rejects it.
 */
describe("InterviewRoom submitted-result generation", () => {
  it("clears the generation of a submitted result but keeps a pre-POST capture scoped", () => {
    expect(submittedTurnResult("reply")).toEqual({ generation: null, body: "reply" });
    expect(capturedTurnResult(4, "capture")).toEqual({ generation: 4, body: "capture" });
  });

  it("applies a submitted reply after a mic restart and skips a stale pre-POST capture", () => {
    const room = createRoomQueue();
    // Reserve the slot under generation 1, RESTART the mic, then settle the
    // already-submitted reply. Settling before the restart would not exercise
    // the room-lifetime rule this regression is about.
    const first = room.queue.issue();
    expect(first).toBe(1);
    room.generation.current = 2;
    room.queue.settle(first, submittedTurnResult({ label: "reply from old mic" }));
    expect(room.applied).toEqual([{ label: "reply from old mic" }]);

    // A capture rejected before its POST cannot pollute the newer mic session,
    // but its slot still advances so later results are not stranded.
    room.queue.settle(room.queue.issue(), capturedTurnResult(1, { label: "stale capture" }));
    expect(room.applied).toEqual([{ label: "reply from old mic" }]);

    room.queue.settle(room.queue.issue(), submittedTurnResult({ label: "reply from new mic" }));
    expect(room.applied).toEqual([
      { label: "reply from old mic" },
      { label: "reply from new mic" },
    ]);
  });

  it("batch: applies an endCall response selected AFTER the mic restart", () => {
    const room = createRoomQueue();
    // submitWindow reserves its slot and starts the POST under generation 1.
    const window = room.queue.issue();
    room.generation.current = 2;

    // The response is read and selected only after the mic restarted. It is
    // room-lifetime state, so the endCall reply must still be applied.
    room.queue.settle(window, submittedTurnResult({ label: "batch reply", endCall: true }));
    expect(room.applied).toEqual([{ label: "batch reply", endCall: true }]);

    // A different window captured before its POST in the old mic session is
    // still discarded even though its slot settles after the restart.
    room.queue.settle(room.queue.issue(), capturedTurnResult(1, { label: "stale batch window" }));
    expect(room.applied).toEqual([{ label: "batch reply", endCall: true }]);
  });

  it("live: applies an endCall retry response selected AFTER the mic restart", () => {
    const room = createRoomQueue();
    // submitLiveTranscript issued this slot under the old mic session.
    const transcript = room.queue.issue();
    room.generation.current = 2;

    // A new transcript rejected before its POST is stale and cannot apply.
    room.queue.settle(transcript, capturedTurnResult(1, { label: "stale live transcript" }));
    expect(room.applied).toEqual([]);

    // An explicit retry replays an already-submitted answer; its endCall
    // response is room-lifetime state and must survive the restart.
    room.queue.settle(room.queue.issue(), submittedTurnResult({ label: "live retry", endCall: true }));
    expect(room.applied).toEqual([{ label: "live retry", endCall: true }]);
  });

  it("rejects a submitted response once the room has closed or unmounted", () => {
    const closed = createRoomQueue();
    closed.ended.current = true;
    closed.queue.settle(closed.queue.issue(), submittedTurnResult({ label: "after end", endCall: true }));
    expect(closed.applied).toEqual([]);

    const unmounted = createRoomQueue();
    unmounted.mounted.current = false;
    unmounted.queue.settle(unmounted.queue.issue(), submittedTurnResult({ label: "after unmount", endCall: true }));
    expect(unmounted.applied).toEqual([]);
  });
});
