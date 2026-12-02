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

export interface StreamingAudio {
  /** Resume/create the context from a user gesture. */
  unlock: () => void;
  /** Reads a PCM stream and schedules every chunk as it arrives. */
  playPcmStream: (body: ReadableStream<Uint8Array>) => Promise<void>;
  /** Stops scheduled audio and resets the queue. */
  stop: () => void;
  /** Releases the AudioContext on unmount. */
  dispose: () => void;
}

export function useStreamingAudio(): StreamingAudio {
  const contextRef = useRef<AudioContext | null>(null);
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
      contextRef.current = new Ctor();
    }
    return contextRef.current;
  }, []);

  const unlock = useCallback(() => {
    const context = ensureContext();
    if (context?.state === "suspended") void context.resume().catch(() => undefined);
  }, [ensureContext]);

  const stop = useCallback(() => {
    generationRef.current += 1;
    const reader = activeReaderRef.current;
    activeReaderRef.current = null;
    if (reader) void reader.cancel().catch(() => undefined);
    for (const source of sourcesRef.current) {
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
    }
    sourcesRef.current = [];
    nextTimeRef.current = 0;
  }, []);

  const playPcmStream = useCallback(
    async (body: ReadableStream<Uint8Array>) => {
      // A new reply owns the context: hard-stop and cancel the previous
      // reader before scheduling this one.
      stop();
      const generation = generationRef.current;
      const context = ensureContext();
      if (!context) return;
      if (context.state === "suspended") await context.resume().catch(() => undefined);
      if (context.state !== "running") return;

      const reader = body.getReader();
      activeReaderRef.current = reader;
      let leftover: Uint8Array | null = null;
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
          source.connect(context.destination);
          sourcesRef.current.push(source);
          source.onended = () => {
            sourcesRef.current = sourcesRef.current.filter((item) => item !== source);
          };
          const startAt = Math.max(context.currentTime + 0.03, nextTimeRef.current);
          source.start(startAt);
          nextTimeRef.current = startAt + buffer.duration;
        }
      } catch (error) {
        // A replaced/stopped playback is expected: stop() bumps the generation
        // and cancels the reader. Anything else is a real truncated-stream
        // failure, and the caller must be able to tell it apart from success.
        if (generation !== generationRef.current) return;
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
    [ensureContext, stop],
  );

  const dispose = useCallback(() => {
    stop();
    const context = contextRef.current;
    contextRef.current = null;
    if (context) void context.close().catch(() => undefined);
  }, [stop]);

  useEffect(() => () => dispose(), [dispose]);

  return { unlock, playPcmStream, stop, dispose };
}
