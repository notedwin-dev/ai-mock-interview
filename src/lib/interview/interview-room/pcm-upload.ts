/**
 * Bounded serial uploader for the live transcription bridge's PCM windows.
 *
 * Capture order must be preserved: a later window is sent only after the
 * previous upload settles. A stalled upload must not retain every later window
 * forever, so the queue has both a maximum number of pending windows and a
 * per-upload deadline. Reaching any bound — overflow, timeout or a rejected
 * delivery — fails the bridge instead of buffering the candidate's microphone
 * audio without transcription.
 */

/** Windows are lost after this deadline because the provider cannot keep up. */
export const PCM_UPLOAD_TIMEOUT_MS = 10_000;
/** At most this many windows (active + queued) may await the provider. */
export const MAX_PENDING_PCM_UPLOADS = 6;

export type PcmUploadFailure = "overflow" | "timeout" | "delivery";

/** Reject a provider response that did not accept this PCM window. */
export function assertPcmUploadOk(response: { ok: boolean; status: number }): void {
  if (!response.ok) {
    throw new Error(`PCM upload was rejected with status ${response.status}.`);
  }
}

export interface BoundedPcmUploader {
  /** Queue one window. Returns false once the uploader is closed. */
  push(base64: string): boolean;
  /**
   * Stop accepting windows. The default drains already-queued windows for a
   * graceful mic-off; `discard` aborts the active upload and invalidates every
   * queued one for room teardown.
   */
  stop(options?: { discard?: boolean }): Promise<void>;
}

export function createBoundedPcmUploader(options: {
  upload: (base64: string, signal: AbortSignal) => Promise<unknown>;
  onFailure: (reason: PcmUploadFailure) => void;
  maxPending?: number;
  timeoutMs?: number;
}): BoundedPcmUploader {
  const maxPending = options.maxPending ?? MAX_PENDING_PCM_UPLOADS;
  const timeoutMs = options.timeoutMs ?? PCM_UPLOAD_TIMEOUT_MS;
  let pending = 0;
  let accepting = true;
  let discard = false;
  let failed = false;
  let active: AbortController | null = null;
  let chain: Promise<void> = Promise.resolve();

  const fail = (reason: PcmUploadFailure) => {
    if (failed) return;
    failed = true;
    accepting = false;
    // A bridge that could not keep up is stopped: remaining queued windows are
    // discarded rather than posted after the failure notice.
    discard = true;
    active?.abort();
    options.onFailure(reason);
  };

  const run = async (base64: string) => {
    try {
      if (discard) return;
      const controller = new AbortController();
      active = controller;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        await options.upload(base64, controller.signal);
      } catch {
        // A deliberate teardown abort is silent. A deadline is a timeout; any
        // other rejection (network failure or a rejected HTTP response) is a
        // delivery failure that must stop the relay instead of losing audio
        // silently while the microphone stays on.
        if (timedOut) fail("timeout");
        else if (!discard) fail("delivery");
      } finally {
        clearTimeout(timer);
        if (active === controller) active = null;
      }
    } finally {
      pending -= 1;
    }
  };

  return {
    push(base64: string): boolean {
      if (!accepting) return false;
      if (pending >= maxPending) {
        fail("overflow");
        return false;
      }
      pending += 1;
      chain = chain.then(() => run(base64)).catch(() => undefined);
      return true;
    },

    async stop(stopOptions: { discard?: boolean } = {}): Promise<void> {
      accepting = false;
      if (stopOptions.discard) {
        discard = true;
        active?.abort();
        // The active upload is being aborted; waiting for a provider that
        // ignores abort would make room teardown hang. No queued window starts
        // because every task re-checks `discard` before uploading.
        return;
      }
      await chain;
    },
  };
}
