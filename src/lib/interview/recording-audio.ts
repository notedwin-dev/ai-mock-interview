/**
 * Audio side of the candidate's review recording.
 *
 * The interview's audio does not live in one stream: composed playback runs in
 * a Web Audio graph and the microphone arrives separately (and changes every
 * time the candidate mutes), while the realtime room exposes remote and local
 * tracks through LiveKit. This mixer gives the recorder one stable audio track
 * and lets sources be attached and detached while it records.
 */

export interface RecordingMixer {
  /** A live audio-only stream the recorder can include next to the camera. */
  readonly stream: MediaStream;
  /**
   * Mix one stream's audio into the recording. Returns a detach function that
   * only disconnects from the mix; the caller keeps ownership of the tracks.
   */
  attach(stream: MediaStream): () => void;
  dispose(): void;
}

type AudioContextCtor = new () => AudioContext;

function defaultContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor })
      .webkitAudioContext;
  if (!ctor) return null;
  try {
    return new ctor();
  } catch {
    return null;
  }
}

export function createRecordingMixer(
  createContext: () => AudioContext | null = defaultContext,
): RecordingMixer | null {
  const context = createContext();
  if (!context) return null;

  const destination = context.createMediaStreamDestination();

  // Keep the destination's track alive from the first moment so MediaRecorder
  // can be constructed before any real audio source exists. A silent constant
  // source contributes nothing to the mix; it only keeps the graph running.
  let keepAlive: { stop?: () => void } | null = null;
  try {
    const silence = context.createConstantSource();
    silence.offset.value = 0;
    silence.connect(destination);
    silence.start();
    keepAlive = silence;
  } catch {
    keepAlive = null;
  }

  void context.resume?.().catch(() => undefined);

  return {
    stream: destination.stream,
    attach(source: MediaStream) {
      const nodes: AudioNode[] = [];
      try {
        for (const track of source.getAudioTracks()) {
          const node = context.createMediaStreamSource(
            new MediaStream([track]),
          );
          node.connect(destination);
          nodes.push(node);
        }
      } catch {
        // One unusable source must not stop the rest of the recording.
      }
      return () => {
        for (const node of nodes) {
          try {
            node.disconnect();
          } catch {
            // Already disconnected.
          }
        }
      };
    },
    dispose() {
      try {
        keepAlive?.stop?.();
      } catch {
        // Already stopped.
      }
      try {
        void context.close().catch(() => undefined);
      } catch {
        // Already closed.
      }
      for (const track of destination.stream.getAudioTracks()) {
        try {
          track.stop();
        } catch {
          // Already ended.
        }
      }
    },
  };
}
