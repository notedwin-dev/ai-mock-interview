import { describe, expect, it } from "vitest";
import { decodeMsgpack, encodeMsgpack } from "./msgpack";

describe("msgpack binary frames", () => {
  it("round-trips the 40 ms PCM frames Fish realtime ASR sends", () => {
    // 40 ms of 16 kHz mono s16le is 1280 bytes, which needs bin16.
    const pcm = new Uint8Array(1280);
    for (let index = 0; index < pcm.length; index += 1) pcm[index] = index & 0xff;

    const decoded = decodeMsgpack(encodeMsgpack({ type: "audio", data: pcm }));

    expect(decoded?.type).toBe("audio");
    expect(decoded?.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(decoded?.data as Uint8Array)).toEqual(Array.from(pcm));
  });

  it("round-trips a frame larger than 65535 bytes with bin32", () => {
    const pcm = new Uint8Array(70_000);
    pcm[0] = 7;
    pcm[pcm.length - 1] = 9;

    const decoded = decodeMsgpack(encodeMsgpack({ type: "audio", data: pcm }));

    const value = decoded?.data as Uint8Array;
    expect(value.byteLength).toBe(pcm.byteLength);
    expect(value[0]).toBe(7);
    expect(value[value.length - 1]).toBe(9);
  });

  it("round-trips the context_add item array", () => {
    const decoded = decodeMsgpack(
      encodeMsgpack({
        type: "context_add",
        items: [{ role: "assistant", text: "Tell me about a recent project." }],
      }),
    );

    expect(decoded?.items).toEqual([{ role: "assistant", text: "Tell me about a recent project." }]);
  });
});
