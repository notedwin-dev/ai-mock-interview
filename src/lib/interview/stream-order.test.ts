import { describe, expect, it } from "vitest";
import { createStreamOrder } from "./stream-order";

/** Flush all pending microtasks, including deferred checks and their observers. */
function flush() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe("createStreamOrder", () => {
  it("does not let a rejected request free a successor ahead of an earlier valid one", async () => {
    const order = createStreamOrder();
    const first = order.reserve("stream-1");
    const rejected = order.reserve("stream-1");
    const third = order.reserve("stream-1");

    let thirdStarted = false;
    const observeThird = third.previous.then(() => {
      thirdStarted = true;
    });
    let firstChecked = false;
    first.previous.then(() => {
      firstChecked = true;
    });

    // The rejected slot's release cannot complete while `first` is pending.
    const releasingRejected = rejected.release();
    await flush();
    expect(firstChecked).toBe(true);
    expect(thirdStarted).toBe(false);

    await first.release();
    await releasingRejected;
    await observeThird;
    expect(thirdStarted).toBe(true);
    await third.release();
  });

  it("does not let one stream block an unrelated stream", async () => {
    const order = createStreamOrder();
    const slow = order.reserve("stream-1");
    const other = order.reserve("stream-2");

    let otherStarted = false;
    const observeOther = other.previous.then(() => {
      otherStarted = true;
    });
    await observeOther;
    expect(otherStarted).toBe(true);

    await other.release();
    await slow.release();
  });

  it("orders by rank on the same key when the earlier rank is already reserved", async () => {
    const order = createStreamOrder();
    order.open(1);
    order.open(2);

    const earlier = order.reserve("stream-1", 1);
    const later = order.reserve("stream-1", 2);
    let laterStarted = false;
    const observeLater = later.previous.then(() => {
      laterStarted = true;
    });
    let earlierChecked = false;
    earlier.previous.then(() => {
      earlierChecked = true;
    });

    // Wait for the earlier rank's check and its observer to have run while
    // that rank is still unreleased; only then assert the later slot is held.
    await flush();
    expect(earlierChecked).toBe(true);
    expect(laterStarted).toBe(false);

    await earlier.release();
    await later.previous;
    await observeLater;
    expect(laterStarted).toBe(true);
    await later.release();
  });

  it("does not let an earlier rank on another key block a later rank", async () => {
    const order = createStreamOrder();
    order.open(1);
    order.open(2);
    const a = order.reserve("stream-1", 1);
    const b = order.reserve("stream-2", 2);

    let bStarted = false;
    await b.previous.then(() => {
      bStarted = true;
    });
    expect(bStarted).toBe(true);

    await a.release();
    await b.release();
  });

  it("holds an inclusive slot for an unkeyed earlier rank until it settles", async () => {
    const order = createStreamOrder();
    order.open(1);
    const inclusive = order.reserve("stream-1", 2, true);

    let started = false;
    const observe = inclusive.previous.then(() => {
      started = true;
    });
    await flush();
    expect(started).toBe(false);

    const pendingPost = order.reserve("stream-1", 1);
    await pendingPost.release();
    await inclusive.previous;
    await observe;
    expect(started).toBe(true);
    await inclusive.release();
  });

  it("orders a rank keyed at open before a later same-stream rank", async () => {
    const order = createStreamOrder();
    // The transport already told us the stream id, so no body read (and no
    // later `reserve`) is needed for this rank to be a same-stream blocker.
    order.open(1, "stream-1");
    const later = order.reserve("stream-1", 2);

    let laterStarted = false;
    const observeLater = later.previous.then(() => {
      laterStarted = true;
    });
    await flush();
    expect(laterStarted).toBe(false);

    await order.reserve("stream-1", 1).release();
    await later.previous;
    await observeLater;
    expect(laterStarted).toBe(true);
    await later.release();
  });

  it("lets an unkeyed rank block only inclusive waiters in its own generation", async () => {
    const order = createStreamOrder();
    // A body-only upload for generation A stalls before it learns its key.
    order.open(1, null, "gen-a");
    const inA = order.reserve("stream-a", 2, true, "gen-a");
    const inB = order.reserve("stream-b", 3, true, "gen-b");

    let bStarted = false;
    const observeB = inB.previous.then(() => {
      bStarted = true;
    });
    await observeB;
    await flush();
    expect(bStarted).toBe(true); // unrelated generation is never held up

    let aStarted = false;
    const observeA = inA.previous.then(() => {
      aStarted = true;
    });
    await flush();
    expect(aStarted).toBe(false); // same generation preserves upload order

    order.abandon(1);
    await observeA;
    expect(aStarted).toBe(true);
    await inA.release();
    await inB.release();
  });
});
