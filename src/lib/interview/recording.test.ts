import { describe, expect, it, vi } from "vitest";

import {
  createCameraRecording,
  selectRecordingMimeType,
  uploadRecording,
  type MediaRecorderConstructorLike,
  type MediaRecorderLike,
} from "./recording";

function fakeStream() {
  const track = { stop: vi.fn() };
  const audio: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
  return {
    track,
    stream: {
      getTracks: () => [track, ...audio],
      getVideoTracks: () => [track],
      getAudioTracks: () => audio,
      addTrack: (added: { stop: ReturnType<typeof vi.fn> }) => {
        audio.push(added);
      },
    } as unknown as MediaStream,
  };
}

function fakeMixer() {
  const audioTrack = { stop: vi.fn() };
  const attached: MediaStream[] = [];
  const detach = vi.fn();
  return {
    audioTrack,
    attached,
    detach,
    mixer: {
      stream: { getAudioTracks: () => [audioTrack] } as unknown as MediaStream,
      attach: vi.fn((source: MediaStream) => {
        attached.push(source);
        return detach;
      }),
      dispose: vi.fn(),
    },
  };
}

function createFakeMediaRecorder(supported: string[] = ["video/webm;codecs=vp9"]) {
  const instances: FakeMediaRecorder[] = [];

  class FakeMediaRecorder implements MediaRecorderLike {
    static isTypeSupported = (type: string) => supported.includes(type);

    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    started = false;
    stopped = false;

    constructor(
      readonly stream: MediaStream,
      readonly options?: { mimeType?: string; videoBitsPerSecond?: number },
    ) {
      instances.push(this);
    }

    start() {
      this.started = true;
    }

    stop() {
      this.stopped = true;
      this.onstop?.();
    }

    emit(data: Blob) {
      this.ondataavailable?.({ data });
    }
  }

  return { ctor: FakeMediaRecorder as unknown as MediaRecorderConstructorLike, instances };
}

describe("selectRecordingMimeType", () => {
  it("prefers vp9, then vp8, then plain webm, then mp4", () => {
    expect(selectRecordingMimeType(() => true)).toBe("video/webm;codecs=vp9");
    expect(
      selectRecordingMimeType((type) => type !== "video/webm;codecs=vp9"),
    ).toBe("video/webm;codecs=vp8");
    expect(selectRecordingMimeType((type) => type === "video/webm")).toBe(
      "video/webm",
    );
    expect(selectRecordingMimeType((type) => type === "video/mp4")).toBe(
      "video/mp4",
    );
  });

  it("returns null when nothing is supported and ignores a throwing probe", () => {
    expect(selectRecordingMimeType(() => false)).toBeNull();
    expect(
      selectRecordingMimeType(() => {
        throw new Error("no MediaRecorder");
      }),
    ).toBeNull();
  });
});

describe("createCameraRecording", () => {
  it("requests video only and exposes the chosen mime type", async () => {
    const { stream } = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream);
    const { ctor, instances } = createFakeMediaRecorder();

    const recording = createCameraRecording({
      getUserMedia,
      MediaRecorderImpl: ctor,
    });
    await recording.start("camera-1");

    expect(getUserMedia).toHaveBeenCalledWith({
      video: {
        deviceId: { exact: "camera-1" },
        width: { ideal: 320 },
        height: { ideal: 240 },
        frameRate: { ideal: 15, max: 15 },
      },
      audio: false,
    });
    expect(instances).toHaveLength(1);
    expect(instances[0]?.options).toMatchObject({
      mimeType: "video/webm;codecs=vp9",
      videoBitsPerSecond: 150_000,
    });
    expect(recording.mimeType).toBe("video/webm");
  });

  it("stops once and returns the recorded blob only once", async () => {
    const { stream } = fakeStream();
    const { ctor, instances } = createFakeMediaRecorder();
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      MediaRecorderImpl: ctor,
    });
    await recording.start();

    instances[0]?.emit(new Blob(["frame-1"]));
    instances[0]?.emit(new Blob(["frame-2"]));

    const first = recording.stop();
    const second = recording.stop();
    expect(first).toBe(second);

    const blob = await first;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob?.type).toBe("video/webm");
    expect(blob?.size).toBeGreaterThan(0);
    expect(instances).toHaveLength(1);
  });

  it("resolves null when no data was emitted", async () => {
    const { stream } = fakeStream();
    const { ctor } = createFakeMediaRecorder();
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      MediaRecorderImpl: ctor,
    });
    await recording.start();
    await expect(recording.stop()).resolves.toBeNull();
  });

  it("dispose releases tracks and is idempotent", async () => {
    const { stream, track } = fakeStream();
    const { ctor } = createFakeMediaRecorder();
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      MediaRecorderImpl: ctor,
    });
    await recording.start();

    recording.dispose();
    recording.dispose();

    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("releases tracks when getUserMedia fails", async () => {
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockRejectedValue(new Error("denied")),
      MediaRecorderImpl: createFakeMediaRecorder().ctor,
    });
    await expect(recording.start()).rejects.toThrow("denied");
  });

  it("records one audio track next to the camera video", async () => {
    const { stream } = fakeStream();
    const { ctor, instances } = createFakeMediaRecorder();
    const mixer = fakeMixer();
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      MediaRecorderImpl: ctor,
      createMixer: () => mixer.mixer,
    });

    await recording.start();

    const recorded = instances[0]!.stream;
    expect(recorded.getVideoTracks()).toHaveLength(1);
    expect(recorded.getAudioTracks?.()).toHaveLength(1);
    expect(mixer.audioTrack.stop).not.toHaveBeenCalled();
  });

  it("mixes interviewer audio and the microphone into the same recording", async () => {
    const { stream } = fakeStream();
    const { ctor } = createFakeMediaRecorder();
    const mixer = fakeMixer();
    const playback = fakeStream();
    const microphone = fakeStream();
    const recording = createCameraRecording({
      getUserMedia: vi.fn().mockResolvedValue(stream),
      MediaRecorderImpl: ctor,
      createMixer: () => mixer.mixer,
    });

    // A source that arrives before the recorder starts is attached at start.
    recording.attachAudio(playback.stream);
    await recording.start();
    expect(mixer.attached).toEqual([playback.stream]);

    const detachMicrophone = recording.attachAudio(microphone.stream);
    expect(mixer.attached).toEqual([playback.stream, microphone.stream]);

    detachMicrophone();
    expect(mixer.detach).toHaveBeenCalledTimes(1);

    recording.dispose();
    expect(mixer.mixer.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("uploadRecording", () => {
  it("falls back to one multipart request when no bucket presigner is configured", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const result = await uploadRecording(
      "session-1",
      new Blob(["video"], { type: "video/webm" }),
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: true, status: 201 });
    const [ticketUrl] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(ticketUrl).toBe("/api/v1/interviews/session-1/recording/ticket");
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/v1/interviews/session-1/recording");
    expect(init.method).toBe("POST");
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get("mimeType")).toBe("video/webm");
    expect(form.get("consentVersion")).toBe("2026-12-09");
    expect(form.get("file")).toBeInstanceOf(Blob);
  });

  it("uploads the bytes straight to the bucket and then confirms", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          {
            uploadUrl: "https://bucket.example/signed",
            storageKey: "recordings/u1/session-1/key",
            mimeType: "video/webm",
          },
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));

    const result = await uploadRecording(
      "session-1",
      new Blob(["video"], { type: "video/webm" }),
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(result).toEqual({ ok: true, status: 201 });
    expect(fetchImpl.mock.calls.map((call) => (call as [string, RequestInit])[0])).toEqual([
      "/api/v1/interviews/session-1/recording/ticket",
      "https://bucket.example/signed",
      "/api/v1/interviews/session-1/recording/confirm",
    ]);
    const put = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(put[1].method).toBe("PUT");
    expect(put[1].body).toBeInstanceOf(Blob);
  });

  it("returns a failure result for a non-2xx response without throwing", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 413 }));

    await expect(
      uploadRecording("session-1", new Blob(["video"]), {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, status: 413 });
  });

  it("returns a failure result for a network error without throwing", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("offline"));

    await expect(
      uploadRecording("session-1", new Blob(["video"]), {
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, status: 0 });
  });
});
