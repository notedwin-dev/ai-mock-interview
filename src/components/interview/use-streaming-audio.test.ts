import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useStreamingAudio, type StreamingAudio } from "./use-streaming-audio";

/**
 * The project has no DOM test environment yet, so the hook is rendered by the
 * server renderer purely to obtain its callbacks; `playPcmStream` only touches
 * `window` when it is invoked, and the fake context below supplies that.
 */
class FakeAudioContext {
  state: AudioContextState = "running";
  currentTime = 0;
  destination = {} as AudioDestinationNode;

  createBuffer(_channels: number, length: number, sampleRate: number): AudioBuffer {
    return {
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
  }

  createBufferSource(): AudioBufferSourceNode {
    return {
      buffer: null,
      connect: () => undefined,
      start: () => undefined,
      stop: () => undefined,
      onended: null,
    } as unknown as AudioBufferSourceNode;
  }

  async resume(): Promise<void> {}

  async close(): Promise<void> {}
}

function renderAudioHook(): StreamingAudio {
  const holder: { api?: StreamingAudio } = {};
  function Probe() {
    holder.api = useStreamingAudio();
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  if (!holder.api) throw new Error("The streaming-audio hook did not render.");
  return holder.api;
}

describe("useStreamingAudio.playPcmStream", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = { AudioContext: FakeAudioContext };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it("rejects when the current playback stream fails after audio starts", async () => {
    const api = renderAudioHook();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 0]));
        controller.error(new Error("stream broke"));
      },
    });

    // Truncated speech must not look like a successful playback to the caller.
    await expect(api.playPcmStream(body)).rejects.toThrow("stream broke");
  });

  it("swallows a failure from playback that stop() superseded", async () => {
    const api = renderAudioHook();
    let rejectRead!: (error: unknown) => void;
    const pending = new Promise<ReadableStreamReadResult<Uint8Array>>((_, reject) => {
      rejectRead = reject;
    });
    const body = {
      getReader: () => ({
        read: () => pending,
        cancel: async () => {
          rejectRead(new Error("cancelled by stop"));
        },
        releaseLock: () => undefined,
      }),
    } as unknown as ReadableStream<Uint8Array>;

    const playback = api.playPcmStream(body);
    api.stop();

    await expect(playback).resolves.toBeUndefined();
  });
});
