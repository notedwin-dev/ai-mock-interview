import { describe, expect, it } from "vitest";
import {
  CONTINUATION_MIN_SPEECH_BYTES,
  continuedSpeaking,
  speechBytes,
  SPEECH_FRAME_BYTES,
} from "@/lib/interview/pcm-speech";

/** 16-bit mono PCM window of `ms` milliseconds at a fixed amplitude. */
function pcm(ms: number, amplitude: number): Buffer {
  const samples = Math.round((16_000 * ms) / 1000);
  const buffer = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    // Alternate sign so the DC offset does not inflate the RMS.
    const value = index % 2 === 0 ? amplitude : -amplitude;
    buffer.writeInt16LE(value, index * 2);
  }
  return buffer;
}

describe("pcm speech energy", () => {
  it("counts a loud window as speech", () => {
    const window = pcm(500, 4000);
    expect(speechBytes([window])).toBeGreaterThanOrEqual(window.length - SPEECH_FRAME_BYTES);
  });

  it("ignores the silence the client keeps sending with the mic open", () => {
    expect(speechBytes([pcm(2000, 40)])).toBe(0);
  });

  it("treats 300 ms of speech as a continuation", () => {
    expect(continuedSpeaking([pcm(310, 4000)])).toBe(true);
  });

  it("treats a short burst as backchannel, not a continuation", () => {
    expect(continuedSpeaking([pcm(120, 4000)])).toBe(false);
  });

  it("adds up speech across separate windows", () => {
    const windows = [pcm(200, 4000), pcm(30, 20), pcm(200, 4000)];
    expect(speechBytes(windows)).toBeGreaterThanOrEqual(CONTINUATION_MIN_SPEECH_BYTES);
    expect(continuedSpeaking(windows)).toBe(true);
  });

  it("ignores a trailing odd byte instead of throwing", () => {
    expect(() => speechBytes([Buffer.from([0x01, 0x02, 0x03])])).not.toThrow();
  });
});
