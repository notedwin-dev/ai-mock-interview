/**
 * Browser-side audio capture helpers shared by the composed planner and the
 * composed interview room. These functions are deliberately free of React
 * state: callers supply an `isActive` guard where a cancelled capture must not
 * keep producing PCM.
 */

/** Encode bytes as base64 in chunks, avoiding call-stack limits. */
export function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Convert float samples in [-1, 1] to a base64 16-bit mono PCM window. */
export function encodePcm16Base64(input: Float32Array): string {
  const pcm = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    pcm[i] = Math.max(-1, Math.min(1, input[i])) * 32767;
  }
  return toBase64(pcm.buffer);
}

/**
 * Capture 16 kHz 16-bit mono PCM windows from the live microphone stream.
 * `isActive` is re-checked for every audio window so a cancelled capture stops
 * emitting immediately, not only when the caller later disconnects the nodes.
 */
export function startPcmRelay(
  stream: MediaStream,
  onPcm: (base64: string) => void,
  options: { isActive?: () => boolean } = {},
): () => void {
  const ctx = new AudioContext({ sampleRate: 16000 });
  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  processor.onaudioprocess = (event) => {
    if (options.isActive && !options.isActive()) return;
    onPcm(encodePcm16Base64(event.inputBuffer.getChannelData(0)));
  };
  source.connect(processor);
  processor.connect(ctx.destination);
  return () => {
    processor.disconnect();
    source.disconnect();
    void ctx.close();
  };
}

/** The mime type used for one recorder window. */
export function recorderWindowMime(recorderMime: string | undefined, blobType?: string): string {
  return (recorderMime || blobType || "audio/webm").split(";")[0]!;
}

/**
 * Delivers asynchronous window results in capture order. A later window may
 * transcribe first; it waits until every earlier slot has settled. Failed
 * windows settle as empty values so the sequence still advances.
 */
export function createOrderedWindowDeliverer<T>(deliver: (value: T) => void) {
  let lastSequence = 0;
  let nextToDeliver = 1;
  const results = new Map<number, T>();

  return {
    /** Reserves the next capture-order slot (1, 2, 3, …). */
    issue(): number {
      lastSequence += 1;
      return lastSequence;
    },
    /** Stores a settled slot and delivers every consecutive settled slot. */
    settle(sequence: number, value: T): void {
      results.set(sequence, value);
      while (results.has(nextToDeliver)) {
        const next = results.get(nextToDeliver) as T;
        results.delete(nextToDeliver);
        nextToDeliver += 1;
        deliver(next);
      }
    },
  };
}
