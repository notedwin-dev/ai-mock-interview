/**
 * Pure microphone-level helpers for the conversation room.
 *
 * The speaking pulse is real microphone activity, not transcription. ASR text
 * only arrives at a provider boundary, so driving the pulse from a caption made
 * it appear after the candidate had already stopped talking. These helpers are
 * deliberately DOM-free so the gate and the mute planning can be tested in the
 * node test environment.
 */

/** Root-mean-square level at or above this counts as microphone speech. */
export const MIC_SPEAKING_RMS = 0.02;
/** The speaking pulse outlives the last loud window by this long (400-600 ms). */
export const MIC_SPEAKING_HOLD_MS = 500;
/** How often the analyser is sampled while the microphone is live. */
export const MIC_LEVEL_SAMPLE_MS = 100;

/** RMS amplitude of one captured time-domain window. */
export function computeMicRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export interface MicSpeakingGate {
  /** Feed one sampled level and read the speaking flag for that instant. */
  push(level: number, now: number): boolean;
  /** Forget the last loud window (microphone released). */
  reset(): void;
}

/**
 * The speaking pulse holds briefly through natural pauses and never waits for
 * the transcript. Time is a parameter so the decay is deterministic.
 */
export function createMicSpeakingGate(
  options: { threshold?: number; holdMs?: number } = {},
): MicSpeakingGate {
  const threshold = options.threshold ?? MIC_SPEAKING_RMS;
  const holdMs = options.holdMs ?? MIC_SPEAKING_HOLD_MS;
  let lastLoudAt: number | null = null;
  return {
    push(level: number, now: number): boolean {
      if (level >= threshold) lastLoudAt = now;
      return lastLoudAt !== null && now - lastLoudAt <= holdMs;
    },
    reset(): void {
      lastLoudAt = null;
    },
  };
}

/**
 * Half-duplex rule: the candidate's microphone audio is forwarded to speech
 * recognition only while the interviewer is silent. The interviewer's voice
 * leaves the speakers, so forwarding during playback transcribes the
 * interviewer's own sentence as the candidate's answer.
 *
 * This helper is deliberately transport-free. An adapter must apply it to each
 * capture window using its own window timestamp: `stale` is true when the
 * window ended before the current capture generation (or was buffered across a
 * stop), and `speaking` is the adapter's synchronous mirror of the last
 * `speaking` event. The room hook keeps the same synchronous mirror for its
 * level pulse; neither side may wait for a React render to drop a window.
 */
export function micRelayActive(state: {
  relayStopped: boolean;
  stale: boolean;
  speaking: boolean;
}): boolean {
  return !state.relayStopped && !state.stale && !state.speaking;
}

export type MicTogglePlan =
  | { kind: "start" }
  | {
      kind: "stop";
      /** Flush the already-delivered words before capture stops. */
      flush: boolean;
    };

/**
 * Muting submits what was already said. Whether there is anything to flush is
 * decided from the buffered caption the candidate can see, never from a timer
 * or a provider promise: an empty buffer is a no-op, not a parked draft.
 */
export function planMicToggle(input: {
  micOn: boolean;
  bufferedCaption: string;
}): MicTogglePlan {
  if (!input.micOn) return { kind: "start" };
  return { kind: "stop", flush: input.bufferedCaption.trim().length > 0 };
}
