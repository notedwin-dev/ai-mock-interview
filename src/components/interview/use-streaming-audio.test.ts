import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useStreamingAudio, type StreamingAudio } from "./use-streaming-audio";

/**
 * The project has no DOM test environment yet, so the hook is rendered by the
 * server renderer purely to obtain its callbacks; `playPcmStream` only touches
 * `window` when it is invoked, and the fake context below supplies that.
 */
class FakeGainNode {
  gain = {
    value: 1,
    setTargetAtTime: (value: number) => {
      // The fake applies the ramp immediately so tests can observe the target.
      this.gain.value = value;
    },
    cancelScheduledValues: () => undefined,
  };
  connect = () => undefined;
  disconnect = () => undefined;
}

class FakeBufferSource {
  buffer: AudioBuffer | null = null;
  stopped = false;
  onended: (() => void) | null = null;

  constructor(
    private readonly events: string[],
    private readonly connectTargets: unknown[],
  ) {}

  connect(target: unknown) {
    this.connectTargets.push(target);
  }

  start() {
    // Recorded so tests can prove scheduling happens before `onStart` fires.
    this.events.push("start");
  }

  stop() {
    this.stopped = true;
  }
}

let latestContext: FakeAudioContext | null = null;

/** Records the context production code created so tests can inspect its gain. */
function registerFakeContext(context: FakeAudioContext) {
  latestContext = context;
}

class FakeAudioContext {
  state: AudioContextState = "running";
  currentTime = 0;
  destination = {} as AudioDestinationNode;
  gain = new FakeGainNode();
  connectTargets: unknown[] = [];
  sources: FakeBufferSource[] = [];
  events: string[] = [];

  constructor() {
    registerFakeContext(this);
  }

  createGain(): GainNode {
    return this.gain as unknown as GainNode;
  }

  createBuffer(_channels: number, length: number, sampleRate: number): AudioBuffer {
    return {
      duration: length / sampleRate,
      getChannelData: () => new Float32Array(length),
    } as unknown as AudioBuffer;
  }

  createBufferSource(): AudioBufferSourceNode {
    const source = new FakeBufferSource(this.events, this.connectTargets);
    this.sources.push(source);
    return source as unknown as AudioBufferSourceNode;
  }

  async resume(): Promise<void> {}

  async close(): Promise<void> {}
}

/** A context whose `resume()` never reaches `running`. */
class NeverRunningContext extends FakeAudioContext {
  override state: AudioContextState = "suspended";
  override async resume(): Promise<void> {}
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

async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!predicate()) throw new Error("Timed out waiting for playback to start.");
}

/** A stream that yields one chunk, then holds the reader open until failed. */
function makeControlledStream() {
  let rejectRead: ((error: unknown) => void) | undefined;
  let firstRead = true;
  const body = {
    getReader: () => ({
      read: () => {
        if (firstRead) {
          firstRead = false;
          return Promise.resolve({ done: false, value: new Uint8Array([0, 0]) });
        }
        return new Promise<ReadableStreamReadResult<Uint8Array>>((_resolve, reject) => {
          rejectRead = reject;
        });
      },
      cancel: async () => undefined,
      releaseLock: () => undefined,
    }),
  } as unknown as ReadableStream<Uint8Array>;

  return {
    body,
    fail: (error: unknown) => {
      if (!rejectRead) throw new Error("The stream has no pending read to fail.");
      rejectRead(error);
    },
  };
}

/** A stream that records whether the consumer cancelled or read from it. */
function makeCancelableStream() {
  const state = { cancelled: false, read: false };
  const body = {
    getReader: () => ({
      read: async () => {
        state.read = true;
        return { done: true, value: undefined };
      },
      cancel: async () => undefined,
      releaseLock: () => undefined,
    }),
    cancel: async () => {
      state.cancelled = true;
    },
  } as unknown as ReadableStream<Uint8Array>;

  return { body, state };
}

function singleChunkStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0, 0]));
      controller.close();
    },
  });
}

describe("useStreamingAudio.playPcmStream", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    latestContext = null;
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

  it("cancels the response body when no AudioContext is available", async () => {
    (globalThis as { window?: unknown }).window = {};
    const api = renderAudioHook();
    const { body, state } = makeCancelableStream();

    await expect(api.playPcmStream(body)).resolves.toBeUndefined();

    expect(state.cancelled).toBe(true);
    expect(state.read).toBe(false);
  });

  it("cancels the response body when the context cannot reach running", async () => {
    (globalThis as { window?: unknown }).window = { AudioContext: NeverRunningContext };
    const api = renderAudioHook();
    const { body, state } = makeCancelableStream();

    await expect(api.playPcmStream(body)).resolves.toBeUndefined();

    expect(state.cancelled).toBe(true);
    expect(state.read).toBe(false);
    expect(latestContext?.sources).toHaveLength(0);
  });

  it("stops the current reply's scheduled tail when a read fails", async () => {
    const api = renderAudioHook();
    const stream = makeControlledStream();
    let started = false;
    const playback = api.playPcmStream(stream.body, {
      onStart: () => {
        started = true;
      },
    });
    await waitFor(() => started);

    const sources = latestContext?.sources ?? [];
    expect(sources).toHaveLength(1);
    expect(sources[0]?.stopped).toBe(false);

    stream.fail(new Error("read broke"));

    // The tail must not stay audible after the caller is told playback failed.
    await expect(playback).rejects.toThrow("read broke");
    expect(sources[0]?.stopped).toBe(true);
  });

  it("does not stop a newer reply's sources when an older stream fails", async () => {
    const api = renderAudioHook();
    const first = makeControlledStream();
    let firstStarted = false;
    const firstPlayback = api.playPcmStream(first.body, {
      onStart: () => {
        firstStarted = true;
      },
    });
    await waitFor(() => firstStarted);

    await api.playPcmStream(singleChunkStream());
    const contextSources = latestContext?.sources ?? [];
    const newerSource = contextSources[contextSources.length - 1];
    expect(newerSource).toBeDefined();

    first.fail(new Error("late failure on a replaced stream"));

    await expect(firstPlayback).resolves.toBeUndefined();
    expect(newerSource?.stopped).toBe(false);
  });
});

describe("useStreamingAudio ducking", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    latestContext = null;
    (globalThis as { window?: unknown }).window = { AudioContext: FakeAudioContext };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  it("lowers the master gain on duck and restores it on restore", () => {
    const api = renderAudioHook();
    api.unlock();

    api.duck();
    expect(latestContext?.gain.gain.value).toBe(0.2);

    api.restore();
    expect(latestContext?.gain.gain.value).toBe(1);
  });

  it("resets a ducked gain on explicit stop so the next reply is audible", () => {
    const api = renderAudioHook();
    api.unlock();
    api.duck();

    api.stop();

    expect(latestContext?.gain.gain.value).toBe(1);
  });

  it("keeps a duck raised while the reply was pending when playback starts", async () => {
    const api = renderAudioHook();
    api.unlock();
    api.duck();
    expect(latestContext?.gain.gain.value).toBe(0.2);

    // The reply arriving must not reset a duck that preceded its first chunk.
    await api.playPcmStream(singleChunkStream());

    expect(latestContext?.gain.gain.value).toBe(0.2);
  });

  it("routes scheduled audio through the master gain", async () => {
    const api = renderAudioHook();

    await api.playPcmStream(singleChunkStream());

    expect(latestContext?.connectTargets[0]).toBe(latestContext?.gain);
  });

  it("reports playback start exactly once after the first source starts", async () => {
    const api = renderAudioHook();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 0]));
        controller.enqueue(new Uint8Array([0, 0]));
        controller.close();
      },
    });

    await api.playPcmStream(body, {
      onStart: () => {
        latestContext?.events.push("onStart");
      },
    });

    const events = latestContext?.events ?? [];
    expect(events.filter((event) => event === "onStart")).toHaveLength(1);
    expect(events.filter((event) => event === "start")).toHaveLength(2);
    // The notification must not precede the scheduling it claims.
    expect(events.indexOf("start")).toBeLessThan(events.indexOf("onStart"));
  });
});
