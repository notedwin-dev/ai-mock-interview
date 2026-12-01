import { describe, expect, it } from "vitest";
import { withDeadline } from "./deadline";

describe("withDeadline", () => {
  it("returns the original value when the operation finishes first", async () => {
    const controller = new AbortController();
    const value = { transcript: "I narrowed down the failure." };
    await expect(withDeadline(Promise.resolve(value), controller.signal)).resolves.toBe(value);
  });

  it("preserves the operation error when it fails before the deadline", async () => {
    const controller = new AbortController();
    const error = new Error("provider body failed");
    await expect(withDeadline(Promise.reject(error), controller.signal)).rejects.toBe(error);
  });

  it("rejects immediately with the abort reason if the deadline already passed", async () => {
    const reason = new DOMException("Deadline passed", "TimeoutError");
    const signal = AbortSignal.abort(reason);
    await expect(withDeadline(Promise.resolve("too late"), signal)).rejects.toBe(reason);
  });

  it("rejects even when the provider body ignores abort and never settles", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Deadline passed", "TimeoutError");
    const stalledBody = new Promise<string>(() => {});
    const result = withDeadline(stalledBody, controller.signal);

    controller.abort(reason);

    await expect(result).rejects.toBe(reason);
  });

  it("consumes an operation that rejects after the deadline already passed", async () => {
    const reason = new DOMException("Deadline passed", "TimeoutError");
    const signal = AbortSignal.abort(reason);
    const unhandled: unknown[] = [];
    const onUnhandled = (value: unknown) => {
      unhandled.push(value);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Every caller passes the same signal to fetch, which rejects at once on
      // an aborted signal. The caller needs the abort failure; the operation's
      // own rejection must not surface as an unhandled one.
      await expect(
        withDeadline(Promise.reject(new Error("late failure")), signal),
      ).rejects.toBe(reason);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
