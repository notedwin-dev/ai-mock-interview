import { describe, expect, it } from "vitest";
import {
  abandonAcquiredStream,
  isCancelledRecordingWindow,
  waitForSettlement,
  withDeadline,
} from "./capture";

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

describe("withDeadline", () => {
  it("resolves the work when it finishes first", async () => {
    await expect(withDeadline(Promise.resolve("done"), 50)).resolves.toBe("done");
  });

  it("resolves undefined when the work exceeds the deadline", async () => {
    await expect(
      withDeadline(new Promise<string>(() => undefined), 5),
    ).resolves.toBeUndefined();
  });

  it("resolves undefined for missing work and failed work", async () => {
    await expect(withDeadline(undefined, 5)).resolves.toBeUndefined();
    await expect(withDeadline(Promise.reject(new Error("no")), 50)).resolves.toBeUndefined();
  });
});

describe("waitForSettlement", () => {
  it("reports settled when a reply finishes before the deadline", async () => {
    await expect(waitForSettlement(Promise.resolve(), 50)).resolves.toBe("settled");
  });

  it("reports settled when a reply fails, because the wait is over", async () => {
    await expect(
      waitForSettlement(Promise.reject(new Error("playback failed")), 50),
    ).resolves.toBe("settled");
  });

  it("reports a timeout when closing speech never settles", async () => {
    await expect(
      waitForSettlement(new Promise<void>(() => undefined), 5),
    ).resolves.toBe("timed-out");
  });

  it("treats a missing reply as already settled", async () => {
    await expect(waitForSettlement(null, 5)).resolves.toBe("settled");
    await expect(waitForSettlement(undefined, 5)).resolves.toBe("settled");
  });
});

describe("isCancelledRecordingWindow", () => {
  const base = {
    forceCancel: false,
    generation: 2,
    currentGeneration: 2,
    ended: false,
    cancelled: false,
  };

  it("keeps a live window with the current generation", () => {
    expect(isCancelledRecordingWindow(base)).toBe(false);
  });

  it("discards a final window after end, mic restart or explicit cancel", () => {
    expect(isCancelledRecordingWindow({ ...base, forceCancel: true })).toBe(true);
    expect(isCancelledRecordingWindow({ ...base, generation: 1 })).toBe(true);
    expect(isCancelledRecordingWindow({ ...base, ended: true })).toBe(true);
    expect(isCancelledRecordingWindow({ ...base, cancelled: true })).toBe(true);
  });
});
