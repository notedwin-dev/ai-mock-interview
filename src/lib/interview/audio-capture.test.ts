import { describe, expect, it } from "vitest";
import { encodePcm16Base64, recorderWindowMime, createOrderedWindowDeliverer } from "./audio-capture";
import * as plannerAudio from "./planner/audio-capture";

function decodePcm(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

describe("audio capture helpers", () => {
  it("clamps and encodes mono PCM samples", () => {
    const samples = new Float32Array([0, 1, -1, 0.5, 2, -2]);
    const pcm = decodePcm(encodePcm16Base64(samples));
    expect([...pcm]).toEqual([0, 32767, -32767, 16383, 32767, -32767]);
  });

  it("normalises the recorder mime type", () => {
    expect(recorderWindowMime("audio/webm;codecs=opus", "audio/ogg")).toBe("audio/webm");
    expect(recorderWindowMime("", "audio/ogg;codecs=opus")).toBe("audio/ogg");
    expect(recorderWindowMime(undefined)).toBe("audio/webm");
  });

  it("delivers window results in capture order", () => {
    const delivered: string[] = [];
    const deliverer = createOrderedWindowDeliverer<string>((value) => delivered.push(value));

    const first = deliverer.issue();
    const second = deliverer.issue();
    deliverer.settle(second, "second");
    expect(delivered).toEqual([]);
    deliverer.settle(first, "first");
    expect(delivered).toEqual(["first", "second"]);
  });

  it("advances past an empty failed window", () => {
    const delivered: string[] = [];
    const deliverer = createOrderedWindowDeliverer<string>((value) => delivered.push(value));
    deliverer.settle(deliverer.issue(), "");
    deliverer.settle(deliverer.issue(), "next");
    expect(delivered).toEqual(["", "next"]);
  });

  it("keeps the planner audio entry point re-exporting the shared helpers", () => {
    expect(plannerAudio.encodePcm16Base64).toBe(encodePcm16Base64);
    expect(plannerAudio.createOrderedWindowDeliverer).toBe(createOrderedWindowDeliverer);
  });
});
