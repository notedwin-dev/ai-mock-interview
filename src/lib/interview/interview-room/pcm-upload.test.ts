import { describe, expect, it, vi } from "vitest";
import { assertPcmUploadOk, createBoundedPcmUploader, mergePcmBase64 } from "./pcm-upload";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A tiny stand-in for one 16-bit PCM window with recognisable bytes. */
function windowPcm(byte: number): string {
  return btoa(String.fromCharCode(byte, byte));
}

describe("bounded PCM uploader", () => {
  it("delivers healthy windows serially in capture order and drains on mic-off", async () => {
    const first = deferred();
    const uploaded: string[] = [];
    const upload = vi.fn(async (base64: string) => {
      uploaded.push(base64);
      if (base64 === "one") await first.promise;
    });
    const uploader = createBoundedPcmUploader({
      upload,
      onFailure: vi.fn(),
      maxPending: 4,
    });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    expect(uploader.push("three")).toBe(true);
    await Promise.resolve();
    // The later windows wait behind the first request; they never overtake it.
    expect(uploaded).toEqual(["one"]);

    first.resolve();
    await uploader.stop();
    expect(uploaded).toEqual(["one", "two", "three"]);
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it("surfaces overflow at the pending bound and stops the queue", async () => {
    const onFailure = vi.fn();
    const upload = vi.fn((_base64: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const uploader = createBoundedPcmUploader({
      upload,
      onFailure,
      maxPending: 2,
    });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    await Promise.resolve();
    expect(upload).toHaveBeenCalledTimes(1);

    // Active + queued already fill the bound: no more audio is retained.
    expect(uploader.push("three")).toBe(false);
    expect(onFailure).toHaveBeenCalledWith("overflow");
    await uploader.stop({ discard: true });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("fails and aborts a stalled upload at the per-window deadline", async () => {
    const onFailure = vi.fn();
    const upload = vi.fn((_base64: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const uploader = createBoundedPcmUploader({
      upload,
      onFailure,
      maxPending: 4,
      timeoutMs: 5,
    });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith("timeout"));
    await uploader.stop();

    // The window that timed out is not retried, and the one queued behind it is
    // discarded rather than collecting more microphone audio.
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("discards queued windows and aborts the active upload on room teardown", async () => {
    const onFailure = vi.fn();
    let activeSignal: AbortSignal | null = null;
    const upload = vi.fn((_base64: string, signal: AbortSignal) => {
      activeSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const uploader = createBoundedPcmUploader({
      upload,
      onFailure,
      maxPending: 4,
    });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    await Promise.resolve();
    expect(activeSignal).not.toBeNull();
    expect(activeSignal!.aborted).toBe(false);

    await uploader.stop({ discard: true });
    expect(activeSignal!.aborted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(upload).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("reports a delivery rejection and stops the queue", async () => {
    const onFailure = vi.fn();
    const upload = vi.fn(async (base64: string) => {
      if (base64 === "one") throw new Error("network failed");
    });
    const uploader = createBoundedPcmUploader({ upload, onFailure, maxPending: 4 });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledWith("delivery"));
    await uploader.stop();

    // The failed bridge stops instead of dropping audio while the mic stays on.
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("treats a non-OK upload response as a rejected delivery", () => {
    expect(() => assertPcmUploadOk({ ok: true, status: 200 })).not.toThrow();
    expect(() => assertPcmUploadOk({ ok: false, status: 503 })).toThrow(/503/);
  });

  it("escalates a timed-out graceful drain by discarding queued windows", async () => {
    const onFailure = vi.fn();
    let activeSignal: AbortSignal | null = null;
    const upload = vi.fn((_base64: string, signal: AbortSignal) => {
      activeSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const uploader = createBoundedPcmUploader({ upload, onFailure, maxPending: 4 });

    expect(uploader.push("one")).toBe(true);
    expect(uploader.push("two")).toBe(true);
    await Promise.resolve();
    expect(activeSignal!.aborted).toBe(false);

    // Mic-off starts a graceful drain, then its bounded wait expires.
    const drain = uploader.stop();
    await uploader.stop({ discard: true });
    expect(activeSignal!.aborted).toBe(true);
    await drain;

    expect(upload).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("coalesces windows queued behind an in-flight request into one upload", async () => {
    const gate = deferred();
    const uploaded: string[] = [];
    const upload = vi.fn(async (payload: string) => {
      uploaded.push(payload);
      if (uploaded.length === 1) await gate.promise;
    });
    const uploader = createBoundedPcmUploader({
      upload,
      onFailure: vi.fn(),
      maxPending: 6,
      merge: mergePcmBase64,
    });

    expect(uploader.push(windowPcm(1))).toBe(true);
    expect(uploader.push(windowPcm(2))).toBe(true);
    expect(uploader.push(windowPcm(3))).toBe(true);
    await Promise.resolve();
    // The first request is still in flight, so the rest wait.
    expect(uploaded).toHaveLength(1);

    gate.resolve();
    await uploader.stop();
    // A slow link would otherwise add one window of lag per round trip.
    expect(upload).toHaveBeenCalledTimes(2);
    expect(uploaded[1]).toBe(mergePcmBase64([windowPcm(2), windowPcm(3)]));
  });

  it("concatenates coalesced PCM windows in capture order without gaps", () => {
    const merged = mergePcmBase64([windowPcm(10), windowPcm(20), windowPcm(30)]);
    const bytes = Uint8Array.from(atob(merged), (char) => char.charCodeAt(0));
    expect([...bytes]).toEqual([10, 10, 20, 20, 30, 30]);
  });
});
