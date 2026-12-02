/**
 * Real-provider probe for Gemini Live SMART input transcription.
 *
 * Not a unit test: this script synthesises speech locally, converts it to the
 * exact 16 kHz mono PCM the interview bridge sends, and streams two separate
 * answers through one Gemini Live WebSocket session. It then prints every
 * provider frame so we can see whether the second final transcript includes
 * the first answer (the duplicate-answer risk CodeRabbit raised).
 *
 * Run:
 *   pnpm probe:smart-transcription
 *
 * Requirements: Node 22.18+ (it must strip types for the direct
 * `cumulative-transcript.ts` import), ffmpeg on PATH, Windows System.Speech
 * (for TTS).
 * The Google key comes from GOOGLE_GENERATIVE_AI_API_KEY in .env.
 *
 * Set SMART_PROBE_TTS=fish to synthesize the answers with Fish Audio's free
 * s3-pro-free model instead of Windows SAPI. That uses FISH_AUDIO_API_KEY and
 * tests the ASR path with a more natural, differently-accented voice.
 */
import "dotenv/config";
import { subtractCommittedText } from "../../src/lib/interview/cumulative-transcript.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MODEL_ID = process.env.SMART_PROBE_MODEL ?? "gemini-3.5-transcribe-live";
const TRANSCRIPTION_MODE = process.env.SMART_PROBE_MODE ?? "SMART";
const TTS = process.env.SMART_PROBE_TTS ?? "sapi";
const API_KEY = process.env.GOOGLE_GENERATIVE_AI_API_KEY ?? "";
const FISH_KEY = process.env.FISH_AUDIO_API_KEY ?? "";
const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const UTTERANCES = [
  "I used Vue for the frontend.",
  "I wrote tests for the components.",
];

// Same pacing as the browser: 100 ms windows of 16 kHz s16le mono.
const CHUNK_MS = 100;
const BYTES_PER_MS = 16000 * 2 / 1000;
const GAP_MS = 2500;
const TAIL_MS = 2500;

if (!API_KEY) {
  console.error("GOOGLE_GENERATIVE_AI_API_KEY is not set (.env).");
  process.exit(2);
}

function run(command, args, label) {
  const result = spawnSync(command, args, { encoding: "buffer" });
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (${result.status}): ${result.stderr?.toString() ?? ""}`,
    );
  }
  return result.stdout;
}

function synthWav(text, wavPath) {
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$s.Rate = 0",
    `$s.SetOutputToWaveFile('${wavPath.replaceAll("'", "''")}')`,
    `$s.Speak('${text.replaceAll("'", "''")}')`,
    "$s.Dispose()",
  ].join("; ");
  // -NoProfile keeps a user profile from changing the voice or output.
  run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], `SAPI "${text}"`);
}

async function synthWavFish(text, wavPath) {
  if (!FISH_KEY) throw new Error("FISH_AUDIO_API_KEY is required for SMART_PROBE_TTS=fish.");
  const response = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      authorization: `Bearer ${FISH_KEY}`,
      "content-type": "application/json",
      model: "s3-pro-free",
    },
    body: JSON.stringify({ text, format: "wav" }),
  });
  if (!response.ok) {
    throw new Error(`Fish TTS "${text}" failed: HTTP ${response.status} ${await response.text()}`);
  }
  writeFileSync(wavPath, new Uint8Array(await response.arrayBuffer()));
}

function wavToPcm16k(wavPath) {
  return run(
    "ffmpeg",
    ["-v", "error", "-i", wavPath, "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "16000", "-ac", "1", "-"],
    `ffmpeg ${path.basename(wavPath)}`,
  );
}

function silence(ms) {
  return Buffer.alloc(Math.round(ms * BYTES_PER_MS));
}

function chunkPcm(pcm, ms) {
  const size = Math.round(ms * BYTES_PER_MS);
  const chunks = [];
  for (let offset = 0; offset < pcm.length; offset += size) {
    chunks.push(pcm.subarray(offset, Math.min(offset + size, pcm.length)));
  }
  return chunks;
}

const dir = mkdtempSync(path.join(tmpdir(), "smart-probe-"));
const utterancePcm = [];

try {
  for (const [index, text] of UTTERANCES.entries()) {
    const wav = path.join(dir, `answer-${index + 1}.wav`);
    if (TTS === "fish") {
      await synthWavFish(text, wav);
      console.log(`synthesised with Fish s3-pro-free: ${JSON.stringify(text)}`);
    } else {
      synthWav(text, wav);
    }
    utterancePcm.push(wavToPcm16k(wav));
  }
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  console.error(String(error.message ?? error));
  process.exit(2);
}

// Timeline: answer 1, silence, answer 2, silence. Silence is real PCM; the
// browser keeps sending windows while the candidate thinks, so the provider's
// VAD, not a socket gap, decides where an answer ends.
const segments = [
  { name: "answer 1", pcm: utterancePcm[0] },
  { name: "gap", pcm: silence(GAP_MS) },
  { name: "answer 2", pcm: utterancePcm[1] },
  { name: "tail", pcm: silence(TAIL_MS) },
];
// Optional experiment: end the input stream after each answer and see whether
// SMART drops its cumulative context. The runtime does NOT do this today.
const END_PER_ANSWER = process.env.SMART_PROBE_END_PER_ANSWER === "1";

const frames = [];
const finals = [];
let transcriptText = "";
let finished = false;

const socket = new WebSocket(`${ENDPOINT}?key=${encodeURIComponent(API_KEY)}`);

function closeSoon(ms) {
  setTimeout(() => {
    if (!finished) {
      finished = true;
      socket.close();
    }
  }, ms);
}

socket.addEventListener("open", () => {
  socket.send(
    JSON.stringify({
      setup: {
        model: MODEL_ID.startsWith("models/") ? MODEL_ID : `models/${MODEL_ID}`,
        generationConfig: { responseModalities: ["TEXT"] },
        // Exactly what src/lib/ai/live-transcribe.ts sends.
        realtimeInputConfig: {
          automaticActivityDetection: {
            endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
            silenceDurationMs: 2000,
          },
        },
        inputAudioTranscription: { mode: TRANSCRIPTION_MODE },
      },
    }),
  );
});

socket.addEventListener("message", async (event) => {
  let raw = event.data;
  if (raw instanceof Blob) raw = await raw.text();
  else if (raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);

  let message;
  try {
    message = JSON.parse(typeof raw === "string" ? raw : "");
  } catch {
    return;
  }

  if (message.setupComplete !== undefined) {
    console.log(`setupComplete — streaming two answers on ONE session (${TRANSCRIPTION_MODE})\n`);
    void streamTimeline();
    return;
  }

  const content = message.serverContent;
  if (!content) {
    console.log("frame:", JSON.stringify(message));
    return;
  }

  const partial = content.interimInputTranscription?.text;
  const final = content.inputTranscription?.text;
  const boundary =
    content.inputTranscription?.finished === true ||
    content.turnComplete === true ||
    content.generationComplete === true;

  frames.push({ partial, final, boundary });
  if (partial) console.log("  interim:", JSON.stringify(partial));
  if (final) {
    transcriptText += final;
    console.log("  FINAL  :", JSON.stringify(final));
  }
  if (boundary) {
    if (transcriptText.trim()) finals.push(transcriptText.trim());
    console.log("  ---- boundary (finished/turnComplete) ----");
    transcriptText = "";
  }
});

socket.addEventListener("error", () => {
  console.error("WebSocket error from Gemini Live.");
  finished = true;
  process.exitCode = 2;
});

socket.addEventListener("close", () => {
  summarize();
});

async function streamTimeline() {
  for (const [index, segment] of segments.entries()) {
    if (index > 0 && END_PER_ANSWER && segments[index - 1].name.startsWith("answer")) {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
      }
      console.log("  (sent audioStreamEnd after the previous answer)");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    for (const chunk of chunkPcm(segment.pcm, CHUNK_MS)) {
      if (socket.readyState !== WebSocket.OPEN) break;
      socket.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              data: chunk.toString("base64"),
              mimeType: "audio/pcm;rate=16000",
            },
          },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, CHUNK_MS));
    }
  }
  // Matches DELETE /asr/stream: explicit end-of-audio, then wait for the
  // provider's last final before closing.
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
  }
  closeSoon(6000);
}

function summarize() {
  clearTimeout(watchdog);
  rmSync(dir, { recursive: true, force: true });
  console.log("\n================ RESULT ================");
  console.log("final transcripts:", JSON.stringify(finals, null, 2));

  if (finals.length < 2) {
    console.log(
      `\nINCONCLUSIVE: expected 2 final answers, saw ${finals.length}. ` +
        "Check the provider frames above; try a longer gap or different speech.",
    );
    process.exit(2);
  }

  const [first, second] = finals;
  const firstWords = first.toLowerCase().replace(/[^a-z0-9 ]/g, "").split(/\s+/).filter(Boolean);
  const secondLower = second.toLowerCase();
  const leaked = firstWords.filter((word) => secondLower.includes(word)).length;
  const duplicate = firstWords.length > 0 && leaked >= Math.ceil(firstWords.length * 0.6);

  console.log("\nraw first :", JSON.stringify(first));
  console.log("raw second:", JSON.stringify(second));

  if (TRANSCRIPTION_MODE === "SMART") {
    // The route converts these cumulative finals into per-answer text with
    // this exact helper; validate the shipped adapter, not a mirror of it.
    let baseline = "";
    const deltas = finals.map((final) => {
      const delta = subtractCommittedText(baseline, final);
      baseline = final;
      return delta;
    });
    const collapse = (value) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const expected = UTTERANCES.map(collapse);
    const matches = deltas.map((delta, index) => collapse(delta) === expected[index]);

    console.log("\nadapter deltas:", JSON.stringify(deltas, null, 2));
    console.log(
      matches.every(Boolean)
        ? "\nADAPTER OK: every cumulative final reduced to its own spoken answer."
        : "\nADAPTER FAILED: a reduced final does not match what was spoken.",
    );
    // Raw duplication is expected under SMART; the adapter is what must pass.
    if (duplicate) console.log("(raw finals are cumulative; that is expected.)");
    process.exit(matches.every(Boolean) ? 0 : 1);
  }

  console.log(
    duplicate
      ? "\nDUPLICATE RISK CONFIRMED: the second final repeats most of the first answer."
      : "\nNO DUPLICATE: the second final is its own answer and does not repeat the first.",
  );
  process.exit(duplicate ? 1 : 0);
}

const watchdog = setTimeout(() => {
  console.error("Probe timed out with no close event.");
  process.exit(2);
}, 60_000);
