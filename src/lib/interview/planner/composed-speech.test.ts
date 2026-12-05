import { afterEach, describe, expect, it, vi } from "vitest";
import {
  playComposedStream,
  releaseUnaryPlayback,
  requestComposedSpeech,
} from "./composed-speech";

const STREAM_URL = "/api/v1/interviews/composed-generation/g1/tts/stream";
const UNARY_URL = "/api/v1/interviews/composed-generation/g1/tts";

function fakeResponse(options: {
  ok?: boolean;
  contentType?: string;
  body?: unknown;
}): Response {
  return {
    ok: options.ok ?? true,
    body: "body" in options ? options.body : {},
    headers: new Headers(
      options.contentType ? { "content-type": options.contentType } : {},
    ),
    blob: async () => new Blob(),
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("composed planner speech requests", () => {
  it("returns the PCM stream directly without calling the unary route", async () => {
    const fetchMock = vi.fn(async () => fakeResponse({ contentType: "audio/L16" }));
    vi.stubGlobal("fetch", fetchMock);

    const speech = await requestComposedSpeech("g1", "Hello", () => true);

    expect(speech?.mode).toBe("stream");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      STREAM_URL,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ text: "Hello" }),
      }),
    );
  });

  it("falls back to unary speech when the stream request rejects", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === STREAM_URL) throw new Error("connection failed");
      return fakeResponse({ contentType: "audio/mpeg" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const speech = await requestComposedSpeech("g1", "Hello", () => true);

    expect(speech?.mode).toBe("unary");
    expect(fetchMock).toHaveBeenLastCalledWith(
      UNARY_URL,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ text: "Hello" }) }),
    );
  });

  it("falls back to unary speech when the stream response is not OK", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === STREAM_URL) return fakeResponse({ ok: false });
      return fakeResponse({ contentType: "audio/mpeg" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const speech = await requestComposedSpeech("g1", "Hello", () => true);

    expect(speech?.mode).toBe("unary");
    expect(fetchMock).toHaveBeenLastCalledWith(UNARY_URL, expect.any(Object));
  });

  it("does not start a fallback for a superseded playback", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("connection failed");
    });
    vi.stubGlobal("fetch", fetchMock);

    const speech = await requestComposedSpeech("g1", "Hello", () => false);

    expect(speech).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports nothing when both speech routes fail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("offline");
    }));

    await expect(requestComposedSpeech("g1", "Hello", () => true)).resolves.toBeNull();
  });
});

describe("stream playback indicator", () => {
  const body = {} as NonNullable<Response["body"]>;

  it("clears the speaking indicator when the current playback fails", async () => {
    const setSpeaking = vi.fn();

    await expect(
      playComposedStream({
        body,
        isCurrent: () => true,
        play: async () => {
          throw new Error("stream truncated");
        },
        setSpeaking,
      }),
    ).rejects.toThrow("stream truncated");

    expect(setSpeaking.mock.calls).toEqual([[true], [false]]);
  });

  it("clears the speaking indicator after successful playback", async () => {
    const setSpeaking = vi.fn();

    await playComposedStream({
      body,
      isCurrent: () => true,
      play: async () => undefined,
      setSpeaking,
    });

    expect(setSpeaking.mock.calls).toEqual([[true], [false]]);
  });

  it("does not clear a newer reply's indicator when this playback is superseded", async () => {
    const setSpeaking = vi.fn();

    await expect(
      playComposedStream({
        body,
        isCurrent: () => false,
        play: async () => {
          throw new Error("superseded");
        },
        setSpeaking,
      }),
    ).rejects.toThrow("superseded");

    expect(setSpeaking).toHaveBeenCalledTimes(1);
    expect(setSpeaking).toHaveBeenCalledWith(true);
  });
});

describe("unary playback release", () => {
  it("detaches the end handler and revokes the object URL", () => {
    const audio = {
      onended: vi.fn(),
      pause: vi.fn(),
    } as unknown as HTMLAudioElement;
    const revoke = vi.fn();

    releaseUnaryPlayback(audio, "blob:previous", revoke);

    expect(audio.onended).toBeNull();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("blob:previous");
  });

  it("is a no-op without a previous player", () => {
    const revoke = vi.fn();
    expect(() => releaseUnaryPlayback(null, null, revoke)).not.toThrow();
    expect(revoke).not.toHaveBeenCalled();
  });
});
