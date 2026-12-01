/**
 * Client-side voice-activity detector for microphone streams.
 *
 * Provider "final" events are not reliable turn boundaries for every ASR
 * provider, and fixed recorder windows split answers mid-sentence. This
 * detector watches the microphone's RMS level and fires once after a short
 * silence that follows actual speech. It is deliberately independent of the
 * ASR wire so the same 800–1200 ms turn boundary applies to streaming and
 * batch transcription.
 *
 * Exported separately from the room components so the threshold logic can be
 * reasoned about (and mocked) without a DOM renderer.
 */

export interface SilenceDetectorOptions {
  /** Silence after speech before `onSilence` fires. Default 1000 ms. */
  silenceMs?: number;
  /** RMS threshold (0–1) that counts as speech. Default 0.02. */
  threshold?: number;
  /** Ignore silence until speech has lasted this long. Default 200 ms. */
  minSpeechMs?: number;
  onSilence: () => void;
  /** Called when a new speech run starts, before it ends. */
  onSpeechStart?: () => void;
}

export interface SilenceDetector {
  stop(): void;
}

interface AudioContextConstructor {
  new (): AudioContext;
}

function audioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const candidate =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextConstructor }).webkitAudioContext;
  return candidate ?? null;
}

/**
 * Starts a detector on a live microphone stream. Returns a handle that always
 * releases the analyser and interval; callers must stop it when the capture
 * session ends. A no-op handle is returned when Web Audio is unavailable.
 */
export function startSilenceDetector(
  stream: MediaStream,
  options: SilenceDetectorOptions,
): SilenceDetector {
  const AudioContextImpl = audioContextConstructor();
  if (!AudioContextImpl) return { stop() {} };

  const silenceMs = options.silenceMs ?? 1000;
  const threshold = options.threshold ?? 0.02;
  const minSpeechMs = options.minSpeechMs ?? 200;

  let context: AudioContext;
  try {
    context = new AudioContextImpl();
  } catch {
    return { stop() {} };
  }
  // The mic gesture normally resumes the context; a rejected resume only means
  // the analyser stays silent, which is the safe failure mode.
  void context.resume().catch(() => undefined);

  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const samples = new Uint8Array(analyser.fftSize);

  let speechStartedAt: number | null = null;
  let lastVoiceAt = 0;

  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (let index = 0; index < samples.length; index += 1) {
      const value = (samples[index]! - 128) / 128;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / samples.length);
    const now = Date.now();
    if (rms >= threshold) {
      if (speechStartedAt === null) {
        speechStartedAt = now;
        options.onSpeechStart?.();
      }
      lastVoiceAt = now;
      return;
    }
    if (speechStartedAt === null) return;
    if (now - lastVoiceAt < silenceMs) return;
    if (now - speechStartedAt < minSpeechMs) return;
    // Re-arm for the next utterance. The callback may stop the recorder or
    // commit the current draft; either way the next speech starts a new turn.
    speechStartedAt = null;
    lastVoiceAt = 0;
    options.onSilence();
  }, 100);

  return {
    stop() {
      clearInterval(timer);
      try {
        source.disconnect();
        analyser.disconnect();
      } catch {
        // Already disconnected by browser teardown.
      }
      void context.close().catch(() => undefined);
    },
  };
}
