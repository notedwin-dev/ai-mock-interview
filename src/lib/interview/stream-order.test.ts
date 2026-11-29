import { describe, expect, it } from "vitest";
import { createStreamOrder } from "./stream-order";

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

    // The rejected slot's release cannot complete while `first` is pending.
    const releasingRejected = rejected.release();
    await Promise.resolve();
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
    await Promise.resolve();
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
    await Promise.resolve();
    expect(started).toBe(false);

    const pendingPost = order.reserve("stream-1", 1);
    await pendingPost.release();
    await inclusive.previous;
    await observe;
    expect(started).toBe(true);
    await inclusive.release();
  });
});
