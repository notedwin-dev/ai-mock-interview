/**
 * Energy check for the turn-decision guard. The composed bridge keeps receiving
 * PCM while the candidate talks, so a semantic gate that answered "complete"
 * from the audio captured before the request can be wrong by the time it
 * returns: the candidate carried on. Comparing the bytes that arrived during the
 * request against a speech threshold distinguishes "still talking" from the
 * silence windows the client keeps sending while the microphone is open.
 */

/** 10 ms of 16 kHz mono 16-bit PCM. */
export const SPEECH_FRAME_BYTES = 320;
/** RMS amplitude (of int16 samples) treated as speech rather than room noise. */
export const SPEECH_RMS_THRESHOLD = 260;
/** Speech that must arrive after the boundary before the turn stays open. */
export const CONTINUATION_MIN_SPEECH_BYTES = 9_600; // ~300 ms

function frameRms(bytes: Uint8Array, offset: number, length: number): number {
  const samples = Math.floor(length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = bytes[offset + index * 2]! | (bytes[offset + index * 2 + 1]! << 8);
    const signed = sample >= 0x8000 ? sample - 0x10000 : sample;
    sum += signed * signed;
  }
  return Math.sqrt(sum / samples);
}

/** Bytes of speech above the threshold across the given PCM windows. */
export function speechBytes(chunks: readonly Uint8Array[]): number {
  let speech = 0;
  for (const chunk of chunks) {
    for (let offset = 0; offset + 2 <= chunk.length; offset += SPEECH_FRAME_BYTES) {
      const length = Math.min(SPEECH_FRAME_BYTES, chunk.length - offset);
      if (frameRms(chunk, offset, length) >= SPEECH_RMS_THRESHOLD) speech += length;
    }
  }
  return speech;
}

/** True when the candidate kept speaking after the provider boundary. */
export function continuedSpeaking(
  chunks: readonly Uint8Array[],
  minimumBytes = CONTINUATION_MIN_SPEECH_BYTES,
): boolean {
  return speechBytes(chunks) >= minimumBytes;
}
