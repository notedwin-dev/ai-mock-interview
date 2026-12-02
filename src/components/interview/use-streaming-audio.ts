"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Plays raw 16-bit little-endian mono PCM chunks from a streaming TTS response.
 *
 * Fish Audio's live socket emits 24 kHz PCM. Web Audio is used instead of
 * `MediaSource` because MSE MP3 support is inconsistent on mobile Safari; raw
 * PCM works everywhere the app already supports. The context must be unlocked
 * from a user gesture (microphone/send click), so callers call `unlock()` there.
 */

const SAMPLE_RATE = 24_000;
/** Interviewer gain while the candidate may be starting to speak. */
const DUCKED_GAIN = 0.2;
/** Short ramp avoids a click when the candidate's voice starts or stops. */
const GAIN_RAMP_SECONDS = 0.03;

export interface StreamingAudio {
  /** Resume/create the context from a user gesture. */
  unlock: () => void;
  /** Reads a PCM stream and schedules every chunk as it arrives. The optional
   *  `onStart` fires once the first chunk is actually scheduled, so callers can
   *  report playback without claiming audio that never started. */
  playPcmStream: (
    body: ReadableStream<Uint8Array>,
    options?: { onStart?: () => void },
  ) => Promise<void>;
  /** Lowers the master gain while the candidate may be taking the turn. */
  duck: () => void;
  /** Restores the master gain to normal playback volume. */
  restore: () => void;
  /** Stops scheduled audio and resets the queue. */
  stop: () => void;
  /** Releases the AudioContext on unmount. */
  dispose: () => void;
}

export function useStreamingAudio(): StreamingAudio {
  const contextRef = useRef<AudioContext | null>(null);
  // One master gain between every source and the destination. Ducking is a
  // volume ramp on this node; individual playback sources stay untouched.
  const gainRef = useRef<GainNode | null>(null);
  // Desired gain even before the context exists, so a duck that precedes
  // unlock/playback is not lost when the node is created.
  const gainValueRef = useRef(1);
  const nextTimeRef = useRef(0);
  const sourcesRef = useRef<AudioBufferSourceNode[]>([]);
  // One playback generation owns the context at a time. A replaced stream must
  // stop reading and scheduling; stopping only the already-scheduled sources
  // lets the old reader enqueue new audio on top of the new reply.
  const generationRef = useRef(0);
  const activeReaderRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);

  const ensureContext = useCallback((): AudioContext | null => {
    if (typeof window === "undefined") return null;
    if (!contextRef.current) {
      const Ctor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      const context = new Ctor();
      contextRef.current = context;
      // Sources connect here instead of straight to the destination so the
      // room can duck the interviewer without re-scheduling playback.
      const gain = context.createGain();
      gain.gain.value = gainValueRef.current;
      gain.connect(context.destination);
      gainRef.current = gain;
    }
    return contextRef.current;
  }, []);

  const setGain = useCallback((value: number) => {
    gainValueRef.current = value;
    const context = contextRef.current;
    const gain = gainRef.current;
    if (!context || !gain) return;
    const param = gain.gain;
    if (typeof param.cancelScheduledValues === "function") {
      param.cancelScheduledValues(context.currentTime);
    }
    if (typeof param.setTargetAtTime === "function") {
      param.setTargetAtTime(value, context.currentTime, GAIN_RAMP_SECONDS);
    } else {
      param.value = value;
    }
  }, []);

  const duck = useCallback(() => setGain(DUCKED_GAIN), [setGain]);
  const restore = useCallback(() => setGain(1), [setGain]);

  const unlock = useCallback(() => {
    const context = ensureContext();
    if (context?.state === "suspended") void context.resume().catch(() => undefined);
  }, [ensureContext]);

  const stopSources = useCallback(() => {
    for (const source of sourcesRef.current) {
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
    }
    sourcesRef.current = [];
  }, []);

  /**
   * Replaces the current playback: bumps the generation, cancels the reader and
   * stops scheduled sources. This deliberately leaves the master gain alone so a
   * duck raised while the reply was still waiting for headers survives the first
   * chunk. Only an explicit `stop()`/teardown restores normal gain.
   */
  const releasePlayback = useCallback(() => {
    generationRef.current += 1;
    const reader = activeReaderRef.current;
    activeReaderRef.current = null;
    if (reader) void reader.cancel().catch(() => undefined);
    stopSources();
    nextTimeRef.current = 0;
  }, [stopSources]);

  const stop = useCallback(() => {
    releasePlayback();
    // A stop ends any duck: the next reply must not start at 0.2 gain.
    setGain(1);
  }, [releasePlayback, setGain]);

  const playPcmStream = useCallback(
    async (
      body: ReadableStream<Uint8Array>,
      options?: { onStart?: () => void },
    ) => {
      // A new reply owns the context: hard-stop and cancel the previous
      // reader before scheduling this one. This is not an explicit stop, so a
      // duck raised while this reply was pending stays in effect.
      releasePlayback();
      const generation = generationRef.current;
      const context = ensureContext();
      if (!context) {
        void body.cancel().catch(() => undefined);
        return;
      }
      if (context.state === "suspended") await context.resume().catch(() => undefined);
      if (context.state !== "running") {
        void body.cancel().catch(() => undefined);
        return;
      }

      const reader = body.getReader();
      activeReaderRef.current = reader;
      let leftover: Uint8Array | null = null;
      let reportedStart = false;
      try {
        for (;;) {
          if (generation !== generationRef.current) {
            await reader.cancel().catch(() => undefined);
            return;
          }
          const { done, value } = await reader.read();
          if (generation !== generationRef.current) {
            await reader.cancel().catch(() => undefined);
            return;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          // PCM chunks should be even-length, but a network chunk boundary can
          // split a sample. Carry the odd byte into the next chunk.
          let bytes = value;
          if (leftover) {
            const merged = new Uint8Array(leftover.byteLength + value.byteLength);
            merged.set(leftover, 0);
            merged.set(value, leftover.byteLength);
            bytes = merged;
            leftover = null;
          }
          if (bytes.byteLength % 2 !== 0) {
            leftover = bytes.slice(bytes.byteLength - 1);
            bytes = bytes.subarray(0, bytes.byteLength - 1);
          }
          if (bytes.byteLength === 0) continue;

          const samples = new Int16Array(
            bytes.buffer,
            bytes.byteOffset,
            Math.floor(bytes.byteLength / 2),
          );
          const buffer = context.createBuffer(1, samples.length, SAMPLE_RATE);
          const channel = buffer.getChannelData(0);
          for (let index = 0; index < samples.length; index += 1) {
            channel[index] = samples[index]! / 32768;
          }
          const source = context.createBufferSource();
          source.buffer = buffer;
          const gain = gainRef.current;
          source.connect(gain ?? context.destination);
          sourcesRef.current.push(source);
          source.onended = () => {
            sourcesRef.current = sourcesRef.current.filter((item) => item !== source);
          };
          const startAt = Math.max(context.currentTime + 0.03, nextTimeRef.current);
          source.start(startAt);
          nextTimeRef.current = startAt + buffer.duration;
          if (!reportedStart) {
            // Report playback only once real audio is scheduled, so a caller
            // never tells the bridge the interviewer is speaking on silence.
            reportedStart = true;
            options?.onStart?.();
          }
        }
      } catch (error) {
        // A replaced/stopped playback is expected: stop() bumps the generation
        // and cancels the reader. Anything else is a real truncated-stream
        // failure, and the caller must be able to tell it apart from success.
        if (generation !== generationRef.current) return;
        // Silence this generation's already-scheduled tail before reporting the
        // failure, otherwise the caller clears the speaking indicator while the
        // tail is still audible. The generation check above guarantees a newer
        // reply's sources are never touched.
        stopSources();
        throw error;
      } finally {
        if (activeReaderRef.current === reader) activeReaderRef.current = null;
        try {
          reader.releaseLock();
        } catch {
          // Already released.
        }
      }
      if (generation !== generationRef.current) return;
      // Resolve only after the last scheduled buffer has played, so callers can
      // clear the "speaking" indicator at the right time.
      const remainingMs = Math.max(0, (nextTimeRef.current - context.currentTime) * 1000);
      if (remainingMs > 0) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, remainingMs);
        });
      }
      if (generation !== generationRef.current) return;
    },
    [ensureContext, releasePlayback, stopSources],
  );

  const dispose = useCallback(() => {
    stop();
    const gain = gainRef.current;
    gainRef.current = null;
    gainValueRef.current = 1;
    if (gain) {
      try {
        gain.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    const context = contextRef.current;
    contextRef.current = null;
    if (context) void context.close().catch(() => undefined);
  }, [stop]);

  useEffect(() => () => dispose(), [dispose]);

  return { unlock, playPcmStream, duck, restore, stop, dispose };
}
