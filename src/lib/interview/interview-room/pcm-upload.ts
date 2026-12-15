/**
 * Bounded serial uploader for the live transcription bridge's PCM windows.
 *
 * Capture order must be preserved: a later window is never posted before the
 * previous request settles. A stalled upload must not retain every later window
 * forever, so the queue has both a maximum number of pending windows and a
 * per-upload deadline. Reaching any bound — overflow, timeout or a rejected
 * delivery — fails the bridge instead of buffering the candidate's microphone
 * audio without transcription.
 *
 * Round-trip time is not guaranteed to stay below the audio window length
 * (256 ms). A slow but healthy link (measured: ~345 ms per request from
 * Malaysia to sin1) made a strictly one-window-per-request relay fall behind by
 * a fixed amount every window until it hit the bound and muted the candidate
 * mid-sentence. Callers that provide `merge` get coalescing instead: windows
 * that arrive while a request is in flight are concatenated into the next
 * request, so the relay keeps up without dropping audio or reordering it.
 */

/** Windows are lost after this deadline because the provider cannot keep up. */
export const PCM_UPLOAD_TIMEOUT_MS = 10_000;
/**
 * At most this many windows (active + queued) may await the provider. Six was
 * too tight on a mobile link: a one-second provider stall queues three windows,
 * so a two-second stall muted the candidate. Two and a half seconds of headroom
 * still bounds the caption lag while surviving a transient stall.
 */
export const MAX_PENDING_PCM_UPLOADS = 10;
/** Windows coalesced into one request at most (~1 s of 16 kHz audio). */
export const MAX_COALESCED_PCM_WINDOWS = 4;

export type PcmUploadFailure = "overflow" | "timeout" | "delivery";

/** Reject a provider response that did not accept this PCM window. */
export function assertPcmUploadOk(response: { ok: boolean; status: number }): void {
  if (!response.ok) {
    throw new Error(`PCM upload was rejected with status ${response.status}.`);
  }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

/**
 * Concatenate base64 PCM16 windows into one payload. The bridge forwards raw
 * little-endian PCM to the provider, so byte concatenation is exactly the same
 * audio stream that separate windows would have produced.
 */
export function mergePcmBase64(chunks: readonly string[]): string {
  if (chunks.length === 0) return "";
  if (chunks.length === 1) return chunks[0]!;
  const parts = chunks.map(decodeBase64);
  const total = parts.reduce((length, part) => length + part.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return encodeBase64(merged);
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
  /**
   * Combine queued windows into one request. Omit to keep the strict
   * one-window-per-request behaviour.
   */
  merge?: (chunks: readonly string[]) => string;
  /** Coalesced windows per request; default `MAX_COALESCED_PCM_WINDOWS`. */
  maxBatch?: number;
}): BoundedPcmUploader {
  const maxPending = options.maxPending ?? MAX_PENDING_PCM_UPLOADS;
  const timeoutMs = options.timeoutMs ?? PCM_UPLOAD_TIMEOUT_MS;
  const merge = options.merge;
  const maxBatch = Math.max(1, options.maxBatch ?? MAX_COALESCED_PCM_WINDOWS);
  let accepting = true;
  let discard = false;
  let failed = false;
  let active: AbortController | null = null;
  let inFlight = 0;
  const queued: string[] = [];
  let running: Promise<void> | null = null;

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

  const send = async (batch: string[]): Promise<void> => {
    if (discard) return;
    const controller = new AbortController();
    active = controller;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const payload = merge && batch.length > 1 ? merge(batch) : batch[0]!;
      await options.upload(payload, controller.signal);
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
  };

  const pump = async (): Promise<void> => {
    while (queued.length > 0 && !discard) {
      const size = merge ? Math.min(maxBatch, queued.length) : 1;
      const batch = queued.splice(0, size);
      inFlight = batch.length;
      await send(batch);
      inFlight = 0;
      if (failed) return;
    }
  };

  const ensureRunning = (): void => {
    if (running) return;
    running = pump().finally(() => {
      running = null;
    });
  };

  return {
    push(base64: string): boolean {
      if (!accepting) return false;
      if (queued.length + inFlight >= maxPending) {
        fail("overflow");
        return false;
      }
      queued.push(base64);
      // The pump starts synchronously for the lowest possible latency; windows
      // pushed while that request is in flight coalesce into the next one.
      ensureRunning();
      return true;
    },

    async stop(stopOptions: { discard?: boolean } = {}): Promise<void> {
      accepting = false;
      if (stopOptions.discard) {
        discard = true;
        active?.abort();
        // The active upload is being aborted; waiting for a provider that
        // ignores abort would make room teardown hang. No queued window starts
        // because the pump re-checks `discard` before each send.
        return;
      }
      await running;
    },
  };
}
