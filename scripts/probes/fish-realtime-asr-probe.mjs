/**
 * Real-provider probe for Fish Audio realtime ASR turn-taking.
 *
 * Not a unit test: it synthesises speech with Fish's free s3-pro-free TTS,
 * streams it through the real `transcribe-stream-2` WebSocket, and checks the
 * behaviour AIMIS needs to stop the interviewer from being interrupted by
 * every "mm-hm":
 *
 *   1. a normal answer is committed as the user's turn;
 *   2. "mm-hm" while the agent is speaking is a backchannel, not a turn;
 *   3. a real interruption while the agent is speaking produces
 *      `user_turn_taken`;
 *   4. a later answer is still committed normally.
 *
 * Run (this endpoint is BILLED — transcribe-stream-2 is not free):
 *   FISH_ASR_ALLOW_PAID=1 node scripts/probes/fish-realtime-asr-probe.mjs
 *
 * The paid guard is deliberate: TTS uses the free s3-pro-free model, but ASR
 * calls are billed per session-hour. Do not run this without an explicit cost
 * decision.
 *
 * Requirements: Node 22.18+ (it must strip types for the direct `msgpack.ts`
 * import), ffmpeg on PATH, FISH_AUDIO_API_KEY in .env.
 */
import "dotenv/config";
import WebSocket from "ws";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeMsgpack, encodeMsgpack } from "../../src/lib/providers/msgpack.ts";

const KEY = process.env.FISH_AUDIO_API_KEY ?? "";
const URL = "wss://api.fish.audio/v1/asr/realtime";
const MODEL = "transcribe-stream-2";
const CHUNK_MS = 40;
const RATE = 16000;
const BYTES_PER_MS = (RATE * 2) / 1000;

const SPOKEN = {
  answer1: "I built the dashboard with React and added unit tests for the components.",
  backchannel: "Uh-huh.",
  interruption: "Actually, hold on. Can you explain the trade-offs before you continue?",
  answer2: "I would cache the responses and measure the hit rate.",
};

if (!KEY) {
  console.error("FISH_AUDIO_API_KEY is not set (.env).");
  process.exit(2);
}

if (process.env.FISH_ASR_ALLOW_PAID !== "1") {
  console.error(
    [
      "Refusing to run: Fish transcribe-stream-2 is a billed endpoint.",
      "This probe requires an explicit cost decision before it may connect.",
      "If you explicitly accept the cost, re-run with:",
      "  FISH_ASR_ALLOW_PAID=1 pnpm probe:fish-asr",
      "Pricing: ~$0.12/session-hour through 2026-12-31, then ~$0.26.",
    ].join("\n"),
  );
  process.exit(3);
}

function run(command, args, label) {
  const result = spawnSync(command, args, { encoding: "buffer" });
  if (result.status !== 0) {
    throw new Error(`${label} failed (${result.status}): ${result.stderr?.toString() ?? ""}`);
  }
  return result.stdout;
}

async function synthPcm(text, wavPath) {
  const response = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
      model: "s3-pro-free",
    },
    body: JSON.stringify({ text, format: "wav" }),
  });
  if (!response.ok) {
    throw new Error(`Fish TTS "${text}" failed: HTTP ${response.status} ${await response.text()}`);
  }
  writeFileSync(wavPath, new Uint8Array(await response.arrayBuffer()));
  return run(
    "ffmpeg",
    ["-v", "error", "-i", wavPath, "-f", "s16le", "-acodec", "pcm_s16le", "-ar", String(RATE), "-ac", "1", "-"],
    `ffmpeg ${path.basename(wavPath)}`,
  );
}

function silence(ms) {
  return Buffer.alloc(Math.round(ms * BYTES_PER_MS));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunks(pcm, ms = CHUNK_MS) {
  const size = Math.round(ms * BYTES_PER_MS);
  const out = [];
  for (let offset = 0; offset < pcm.length; offset += size) {
    out.push(pcm.subarray(offset, Math.min(offset + size, pcm.length)));
  }
  return out;
}

const dir = mkdtempSync(path.join(tmpdir(), "fish-asr-probe-"));
const samples = {};

try {
  for (const [name, text] of Object.entries(SPOKEN)) {
    const wav = path.join(dir, `${name}.wav`);
    samples[name] = await synthPcm(text, wav);
    console.log(`synthesised ${name}: ${JSON.stringify(text)}`);
  }
} catch (error) {
  rmSync(dir, { recursive: true, force: true });
  console.error(String(error.message ?? error));
  process.exit(2);
}

const events = [];
const committed = [];
let finished = false;
let scenarioCompleted = false;
let backchannelEvents = [];

const ws = new WebSocket(URL, {
  headers: { authorization: `Bearer ${KEY}`, model: MODEL },
});

function send(message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (message.type !== "audio") {
    console.log(`  -> ${message.type}${message.speaking === undefined ? "" : ` ${message.speaking}`}`);
  }
  ws.send(encodeMsgpack(message));
}

function logEvent(type, payload) {
  const shown = {};
  for (const key of ["turn_index", "text", "user_turn", "turn_kind", "reason", "language_code"]) {
    if (payload[key] !== undefined) shown[key] = payload[key];
  }
  const suffix = Object.keys(shown).length ? ` ${JSON.stringify(shown)}` : "";
  console.log(`  <- ${type}${suffix}`);
}

function waitFor(predicate, label, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const hit = events.find(predicate);
      if (hit) return resolve(hit);
      if (finished) return reject(new Error(`socket closed while waiting for ${label}`));
      if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${label}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

async function feed(pcm) {
  for (const chunk of chunks(pcm)) {
    send({ type: "audio", data: new Uint8Array(chunk) });
    await new Promise((resolve) => setTimeout(resolve, CHUNK_MS));
  }
}

ws.on("message", (data) => {
  let message;
  try {
    message = decodeMsgpack(new Uint8Array(data));
  } catch (error) {
    console.error(`  <- undecodable frame: ${String(error.message ?? error)}`);
    return;
  }
  if (!message) return;
  const type = String(message.type ?? "");
  logEvent(type, message);
  events.push(message);
  if (type === "committed") committed.push(message);
  if (type === "session_done") {
    // Reaching session_done means every scenario step finished, which
    // summarize() requires before it may report success.
    finished = true;
    scenarioCompleted = true;
    ws.close();
  }
  if (type === "error") console.error("  provider error:", JSON.stringify(message));
});

ws.on("error", (error) => {
  console.error(`WebSocket error: ${error.message}`);
  process.exitCode = 2;
});

ws.on("close", (code) => {
  if (!finished) {
    console.error(`socket closed unexpectedly (code ${code})`);
    process.exitCode = 2;
  }
  summarize();
});

ws.on("open", () => {
  send({
    type: "config",
    audio: { format: "pcm_s16le", sample_rate: RATE, channels: 1 },
    turn_detection: { mode: "auto", eager: true },
    results: {
      drafts: true,
      text_format: "written",
      diarize: false,
      tag_audio_events: false,
      primary_speaker: true,
    },
  });
  void runScenario();
});

async function runScenario() {
  try {
    await waitFor((event) => event.type === "session_started", "session_started");

    console.log("\n[1] normal answer");
    await feed(samples.answer1);
    await feed(silence(2500));
    await waitFor((event) => event.type === "committed" && committed.indexOf(event) === 0, "first committed");

    console.log("\n[2] backchannel while the agent is speaking");
    const beforeBackchannel = events.length;
    send({ type: "agent_speaking", speaking: true });
    send({
      type: "context_add",
      items: [{ role: "assistant", text: "I would start with the data model, then add the streaming layer." }],
    });
    await sleep(500);
    await feed(samples.backchannel);
    await feed(silence(2500));
    await waitFor((event) => event.type === "committed" && committed.indexOf(event) === 1, "backchannel committed");
    // Everything the provider sent for the backchannel utterance. A commit
    // with user_turn:false is not enough on its own: the turn must never have
    // been taken in the first place.
    backchannelEvents = events.slice(beforeBackchannel);
    send({ type: "agent_speaking", speaking: false });
    await sleep(500);

    console.log("\n[3] real interruption while the agent is speaking");
    send({ type: "agent_speaking", speaking: true });
    send({
      type: "context_add",
      items: [
        {
          role: "assistant",
          text: "The trade-off is between latency and consistency, so I would cache responses and measure the hit rate.",
        },
      ],
    });
    const beforeInterrupt = events.length;
    await feed(samples.interruption);
    // Keep sending the silence that follows the speech: turn detection needs
    // that audio to finish deciding whether this was an interruption.
    await feed(silence(2500));
    await waitFor(
      (event) => event.type === "user_turn_taken" && events.indexOf(event) >= beforeInterrupt,
      "user_turn_taken",
      6000,
    );
    // The agent stops as soon as the turn is taken; end the speaking state.
    send({ type: "agent_speaking", speaking: false });
    await waitFor((event) => event.type === "committed" && committed.indexOf(event) === 2, "interruption committed");

    console.log("\n[4] later answer");
    await feed(samples.answer2);
    await feed(silence(2500));
    await waitFor((event) => event.type === "committed" && committed.indexOf(event) === 3, "second answer committed");

    send({ type: "audio_done" });
    await waitFor((event) => event.type === "session_done", "session_done", 8000);
  } catch (error) {
    console.error(`\nSCENARIO FAILED: ${String(error.message ?? error)}`);
    process.exitCode = 1;
    finished = true;
    ws.close();
  }
}

function summarize() {
  clearTimeout(watchdog);
  rmSync(dir, { recursive: true, force: true });
  console.log("\n================ RESULT ================");
  console.log(
    "committed:",
    JSON.stringify(
      committed.map((event) => ({
        turn: event.turn_index,
        text: event.text,
        user_turn: event.user_turn,
        turn_kind: event.turn_kind,
      })),
      null,
      2,
    ),
  );

  const first = committed[0];
  const ack = committed.find((event) => /huh|yeah|right|mhm/i.test(String(event.text ?? "")));
  const interruption = committed.find((event) => /trade-?offs/i.test(String(event.text ?? "")));
  const second = committed.find((event) => /cache the responses/i.test(String(event.text ?? "")));
  const backchannels = events.filter((event) => event.type === "user_backchannel").length;
  const turnTaken = events.filter((event) => event.type === "user_turn_taken").length;
  const backchannelTurnTaken = backchannelEvents.some((event) => event.type === "user_turn_taken");

  const checks = {
    "normal answer is the user's turn": Boolean(first && first.user_turn !== false),
    "acknowledgement did not take the turn": Boolean(ack && ack.user_turn === false),
    "backchannel phase emitted no user_turn_taken": backchannelEvents.length > 0 && !backchannelTurnTaken,
    "real interruption produced user_turn_taken": turnTaken > 0,
    "interruption was committed as the user's turn": Boolean(interruption && interruption.user_turn !== false),
    "later answer is the user's turn": Boolean(second && second.user_turn !== false),
  };

  console.log("\nchecks:");
  for (const [label, ok] of Object.entries(checks)) console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  console.log(
    `\nbackchannel event: ${backchannels > 0 ? "yes" : "no"} ` +
      `(ack classified as ${JSON.stringify(ack?.turn_kind ?? "missing")}; either way it must not take the turn)`,
  );
  // A scenario failure or the watchdog may already have set a nonzero exit
  // code before the socket closed. Never mask it, and only report success
  // (0) after the whole scenario finished and every check passed.
  const previousExitCode = process.exitCode;
  const earlierFailure = typeof previousExitCode === "number" && previousExitCode !== 0;
  const ok = Object.values(checks).every(Boolean) && scenarioCompleted && !earlierFailure;
  console.log(ok ? "\nFISH TURN-TAKING OK" : "\nFISH TURN-TAKING NEEDS TUNING");
  if (earlierFailure) console.log(`preserving exit code ${previousExitCode} from an earlier failure`);
  process.exitCode = ok ? 0 : earlierFailure ? previousExitCode : 1;
}

const watchdog = setTimeout(() => {
  if (!finished) {
    finished = true;
    console.error("Probe timed out.");
    process.exitCode = 2;
    ws.close();
  }
}, 90_000);
