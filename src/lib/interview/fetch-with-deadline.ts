/**
 * Deadline for one ordered turn/ASR request, including its body read.
 *
 * `fetch()` resolving only means the response headers arrived; a provider that
 * stalls the body would otherwise keep the capture-order gate closed and leave
 * the room "thinking" forever. The signal is aborted after `timeoutMs`, which
 * rejects both the request and an in-progress body read.
 */
export const TURN_REQUEST_TIMEOUT_MS = 30_000;

export async function withRequestDeadline<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await work(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
