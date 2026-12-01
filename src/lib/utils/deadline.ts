/**
 * Race a promise against an AbortSignal deadline (PR #14 review). Fetch
 * aborting a socket is not guaranteed to reject a half-read body on every
 * runtime, so callers pass the SAME signal to `fetch` and to body consumption.
 */
export function withDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      // The operation was started with this already-aborted signal, so it may
      // still reject (fetch does). Consume that rejection: returning without a
      // handler would leave it unhandled while the caller only sees the abort.
      promise.catch(() => undefined);
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
