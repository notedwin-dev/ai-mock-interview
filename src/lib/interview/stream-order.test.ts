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
});
