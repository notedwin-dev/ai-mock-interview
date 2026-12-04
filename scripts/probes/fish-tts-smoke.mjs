/**
 * Smoke probe for Fish Audio's free S3 Pro TTS model.
 *
 * Confirms the configured Fish key can synthesize speech before the realtime
 * ASR probe uses that audio. Not a unit test: it calls the live provider.
 *
 * Run:
 *   node scripts/probes/fish-tts-smoke.mjs
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const KEY = process.env.FISH_AUDIO_API_KEY ?? "";
const OUT = path.join(tmpdir(), "fish-s3-pro-free-smoke.wav");

if (!KEY) {
  console.error("FISH_AUDIO_API_KEY is not set (.env).");
  process.exit(2);
}

const response = await fetch("https://api.fish.audio/v1/tts", {
  method: "POST",
  headers: {
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json",
    model: "s3-pro-free",
  },
  body: JSON.stringify({
    text: "I used Vue for the frontend, and I wrote tests for the components.",
    format: "wav",
  }),
});

if (!response.ok) {
  console.error(`Fish TTS failed: HTTP ${response.status}`);
  console.error((await response.text()).slice(0, 500));
  process.exit(2);
}

const bytes = new Uint8Array(await response.arrayBuffer());
writeFileSync(OUT, bytes);
console.log(`OK: ${bytes.byteLength} bytes -> ${OUT}`);
