import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TURN_REQUEST_TIMEOUT_MS, withRequestDeadline } from "./fetch-with-deadline";

describe("withRequestDeadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns completed work and leaves the signal untouched", async () => {
    const result = await withRequestDeadline(50, async (signal) => {
      expect(signal.aborted).toBe(false);
      return "done";
    });

    expect(result).toBe("done");
  });

  it("aborts a stalled request at the deadline", async () => {
    let observed: AbortSignal | null = null;
    const work = withRequestDeadline(25, (signal) => {
      observed = signal;
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    // Attach the rejection handler before aborting so the expected abort is not
    // reported as an unhandled rejection by the test runner.
    const settled = work.then(
      () => new Error("expected the request to time out"),
      (error: unknown) => error as Error,
    );

    await vi.advanceTimersByTimeAsync(24);
    expect(observed!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await settled).message).toBe("aborted");
    expect(observed!.aborted).toBe(true);
  });

  it("uses a bounded default for turn and ASR requests", () => {
    expect(TURN_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
    expect(Number.isFinite(TURN_REQUEST_TIMEOUT_MS)).toBe(true);
  });
});
