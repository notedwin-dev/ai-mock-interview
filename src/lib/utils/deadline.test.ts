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
});
