import "dotenv/config";
import { fileURLToPath } from "node:url";
import { cli, defineAgent, tool, voice, WorkerOptions } from "@livekit/agents";
import { GPTLiveModel as OpenAIGPTLiveModel } from "@livekit/agents/llm/openai_realtime/gpt_live_model";
import { RealtimeModel as OpenAIRealtimeModel } from "@livekit/agents/llm/openai_realtime/realtime_model";
import * as google from "@livekit/agents-plugin-google";
import { RoomEvent } from "@livekit/rtc-node";
import {
  buildInstructions as buildPlannerInstructions,
  CAPTION_TOPIC,
  closingLine,
  greeting,
  TOOL_PARAMETERS,
} from "../src/lib/interview/generation-contract.mjs";
import { interviewOpeningInstruction } from "../src/lib/interview/interview-opening.mjs";
import {
  AIMIS_ELEVENLABS_REALTIME_BASE_URL,
  AIMIS_REALTIME_MODEL_ID,
  AIMIS_REALTIME_ROOM_PROVIDERS,
  AIMIS_WORKER_TOKEN_HEADER,
  CAPTION_TEXT_MAX_CHARS,
  TYPED_TURN_MAX_CHARS,
  TYPED_TURN_TOPIC,
} from "../src/lib/utils/constants.mjs";

// Re-exported so the agent tests exercise the real character guard instead of
// reading `undefined` from this module. The constant stays owned by the shared
// constants module; this is only a pass-through.
export { TYPED_TURN_MAX_CHARS };

/**
 * AIMIS single LiveKit agent. One deployment serves both roles:
 *  - role "generator": plans an interview, submits structured answers
 *  - role "interviewer": conducts the mock interview
 * LiveKit Cloud Build plan allows one deployed agent, so the dispatch metadata
 * carries the role instead of using two agent names. The interviewer runs a
 * native realtime model (Gemini Live by default; OpenAI or ElevenLabs when the
 * dispatch names them).
 */
export const AGENT_NAME = "aimis-agent";
// The agent's exact model ID is admin-fixed and shared with the app through the
// constants module — never hardcoded here (owner decision 2026-11-23).
export const REALTIME_MODEL = AIMIS_REALTIME_MODEL_ID;

/** Providers this worker can actually run inside a LiveKit room. */
export const REALTIME_ROOM_PROVIDERS = AIMIS_REALTIME_ROOM_PROVIDERS;

/**
 * ElevenLabs' OpenAI-Realtime-compatible endpoint (unofficial compatibility
 * layer, not the Speech Engine bridge). The dispatch supplies this URL and a
 * short-lived client secret, never the stored API key.
 */
export const ELEVENLABS_REALTIME_BASE_URL = AIMIS_ELEVENLABS_REALTIME_BASE_URL;

// Owner decision 2026-12-03: keep LOW end-of-speech sensitivity with a
// 1200 ms silence window so short pauses and thinking gaps are less likely to
// end the candidate's turn. Candidate input transcriptions use SMART cleanup;
// interviewer output transcriptions stay VERBATIM.
export const REALTIME_INPUT_CONFIG = {
  automaticActivityDetection: {
    endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
    silenceDurationMs: 1200,
  },
};

/** Candidate input only: SMART cleanup, while interviewer output stays verbatim. */
export const REALTIME_TRANSCRIPTION_CONFIG = {
  inputAudioTranscription: { mode: "SMART" },
  outputAudioTranscription: {},
};

// The custom/non-realtime path has no server-side detection from the realtime
// model, so AgentSession's own endpointing must carry the same patience.
// Both settings are needed: LiveKit uses the model's detection when active.
export const TURN_HANDLING = {
  endpointing: { mode: "fixed", minDelay: 800, maxDelay: 1200 },
};

/**
 * App origin this job's callbacks go to. One deployed agent serves production,
 * staging and developer machines, so the app that dispatched the job publishes
 * its own origin in the metadata. That URL receives worker credentials, so only
 * origins listed in ALLOWED_APP_URLS are honoured; anything else (including a
 * missing value) falls back to APP_URL.
 */
export function resolveAppBase(meta, env = process.env) {
  // Compare canonical origins: the dispatcher sends `new URL(...).origin`, which
  // lowercases the host and drops a default port, so an operator writing
  // `https://aimis.staging.notedwin.dev:443` in ALLOWED_APP_URLS must still match.
  const normalize = (value) => {
    if (typeof value !== "string") return "";
    const trimmed = value.trim();
    if (!trimmed) return "";
    try {
      const url = new URL(trimmed);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return url.origin;
    } catch {
      // Unparseable entries can never match a dispatched origin.
      return "";
    }
  };
  const fallback = normalize(env.APP_URL) || "http://localhost:3000";
  const allowed = new Set(
    String(env.ALLOWED_APP_URLS ?? "")
      .split(",")
      .map((entry) => normalize(entry))
      .filter(Boolean),
  );
  allowed.add(fallback);
  const dispatched = normalize(meta?.appBaseUrl);
  if (!dispatched) return fallback;
  return allowed.has(dispatched) ? dispatched : fallback;
}

/* ------------------------------ shared helpers ------------------------------ */

/** Normalizes a LiveKit chat item into a plain transcript line. */
export function itemText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
    .join("")
    .trim();
}

/**
 * The shared first-turn instruction used by the agent config AND the opening
 * reply. Keeping one function means the realtime worker cannot drift from the
 * composed room's opening greeting or question order.
 */
export function buildOpeningPrompt(meta) {
  return interviewOpeningInstruction({
    jobRole: meta?.jobRole,
    evaluationMode: meta?.evaluationMode,
    firstQuestion: meta?.firstQuestion,
  });
}

export function buildInstructions(meta) {
  const role = meta.jobRole || "the target role";
  const jd = meta.jobDescription || "no job description was supplied";
  const level = meta.experienceLevel || "not supplied";
  const topics = Array.isArray(meta.techStack) && meta.techStack.length
    ? meta.techStack.join(", ")
    : "not supplied";
  const count = meta.questionCount || "not specified";
  // Same wording as buildLiveInterviewInstructions in src/lib/interview/room.ts:
  // the profile may tailor questions but is never treated as established fact.
  const profile = typeof meta.candidateContext === "string" ? meta.candidateContext.trim() : "";
  return [
    "You are the AIMIS AI interviewer conducting a professional mock interview.",
    `Target role: ${role}. Experience level: ${level}. Topics: ${topics}. Planned question count: ${count}. Evaluation mode: ${meta.evaluationMode || "balanced"}. Job description context: ${jd}.`,
    ...(profile
      ? [`Candidate-provided profile (use it only to tailor questions; do not invent details beyond it): ${profile}`]
      : []),
    // No hard-coded language: candidates may answer in Chinese, Malay or any
    // other language. Let the provider auto-detect (owner decision 2026-11-29).
    "Ask one short question at a time, then listen. Use natural follow-ups to probe missing evidence.",
    "Never invent facts about the candidate, the role or the company. Do not discuss protected traits.",
    buildOpeningPrompt(meta),
  ].join(" ");
}

/**
 * Validates the dispatch credential for one realtime provider. Google keeps the
 * process-wide env fallback used by the generator role; OpenAI/ElevenLabs are
 * metadata-only and never borrow another provider's key. ElevenLabs receives a
 * short-lived client secret minted by the app, so its stored key never reaches
 * this worker.
 */
export function realtimeProviderConfig(realtime, env = process.env) {
  if (realtime && !realtime.providerName) {
    throw new Error("The interview dispatch is missing its realtime provider.");
  }
  const dispatchedName = (realtime?.providerName ?? "google").toLowerCase();
  let providerName = dispatchedName;
  if (!REALTIME_ROOM_PROVIDERS.includes(providerName)) {
    // Custom rows are dispatched by canonical host when their label is not a
    // preset name. Unknown hosts fail closed; they never borrow Gemini.
    let host = "";
    try {
      host = realtime?.baseURL ? new URL(realtime.baseURL).hostname.toLowerCase() : "";
    } catch {
      host = "";
    }
    if (host === "generativelanguage.googleapis.com") providerName = "google";
    else if (host === "api.openai.com") providerName = "openai";
    else if (host === "api.elevenlabs.io") providerName = "elevenlabs";
  }
  if (!REALTIME_ROOM_PROVIDERS.includes(providerName)) {
    throw new Error(`The ${dispatchedName} provider is not supported by the LiveKit worker.`);
  }
  const modelId = realtime?.modelId || (providerName === "google" ? REALTIME_MODEL : "");
  if (!modelId) throw new Error(`The ${providerName} dispatch is missing its realtime model.`);
  const apiKey =
    realtime?.apiKey || (providerName === "google" ? env.GOOGLE_GENERATIVE_AI_API_KEY : undefined);
  if (!apiKey) throw new Error(`No ${providerName} credential is available for the agent.`);
  const baseURL =
    providerName === "elevenlabs"
      ? realtime?.baseURL || ELEVENLABS_REALTIME_BASE_URL
      : realtime?.baseURL;
  return { providerName, modelId, apiKey, baseURL };
}

/**
 * OpenAI server VAD keeps the interview's 1200 ms patience. ElevenLabs'
 * compatibility wire only accepts its own session fields, so it is constructed
 * with model/key/baseURL alone; the other provider-specific options are never
 * sent to it (an invalid option would fail the session at connect time).
 */
export const OPENAI_TURN_DETECTION = {
  type: "server_vad",
  silence_duration_ms: 1200,
  create_response: true,
  interrupt_response: true,
};

export function realtimeModelFor(instructions, realtime, env = process.env) {
  const { providerName, modelId, apiKey, baseURL } = realtimeProviderConfig(realtime, env);

  if (providerName === "google") {
    // Gemini Live extended-thinking models require an explicit thinking level;
    // non-thinking models must omit it entirely (per Gemini Live docs).
    const thinkingOptions = modelId.includes("thinking")
      ? { thinkingConfig: { thinkingLevel: "low" } }
      : {};
    return new google.beta.realtime.RealtimeModel({
      model: modelId,
      apiKey,
      instructions,
      // Do not pin `language`: candidates may speak Chinese/Malay and the
      // provider auto-detects per turn (owner decision 2026-11-29).
      ...REALTIME_TRANSCRIPTION_CONFIG,
      realtimeInputConfig: REALTIME_INPUT_CONFIG,
      ...thinkingOptions,
    });
  }

  if (providerName === "elevenlabs") {
    return new OpenAIRealtimeModel({ model: modelId, apiKey, baseURL });
  }

  // OpenAI's `gpt-live-*` family is full-duplex and served by GPTLiveModel at
  // `/live/sessions`; only `gpt-realtime*` ids belong on RealtimeModel's
  // `/realtime` wire. Never substitute the configured id.
  if (modelId.startsWith("gpt-live")) {
    return new OpenAIGPTLiveModel({ model: modelId, apiKey, ...(baseURL ? { baseURL } : {}) });
  }
  return new OpenAIRealtimeModel({
    model: modelId,
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    turnDetection: OPENAI_TURN_DETECTION,
  });
}

function sessionFor(instructions, realtime) {
  return new voice.AgentSession({
    llm: realtimeModelFor(instructions, realtime),
    turnHandling: TURN_HANDLING,
  });
}

/**
 * Publishes caption frames on the data channel. Every frame carries a stable
 * `itemId` so the client can replace a draft with its correction/final without
 * stacking duplicate lines. Partials are unreliable (a later frame supersedes
 * them); finals are reliable and are the only frames persisted server-side.
 */
function captionPublisher(ctx) {
  const encoder = new TextEncoder();
  const lastByItem = new Map();
  let draftCounter = 0;

  function publish(speaker, text, isFinal, itemId) {
    if (!text) return itemId;
    // The persisted row stores this same id (max 120 chars), so a live caption
    // always matches its own turn by identity, never by text.
    const id = (itemId || `${speaker}-unknown`).slice(0, 120);
    const previous = lastByItem.get(id);
    // Throttle only redundant partials: identical text is never republished,
    // and a same/shorter draft inside the grace window is superseded by the
    // next partial. Longer corrections and every final always go through.
    if (
      !isFinal &&
      previous &&
      (previous.text === text ||
        (Date.now() - previous.at < 80 && text.length <= previous.text.length))
    ) {
      return id;
    }
    // Revision is content order for this item (distinct from transport arrival
    // order): the client rejects an older revision, including a shorter draft
    // that arrived after a longer one.
    const revision = previous ? previous.revision + 1 : 0;
    lastByItem.set(id, { text, at: Date.now(), revision });
    void ctx.room.localParticipant.publishData(
      encoder.encode(
        JSON.stringify({ speaker, itemId: id, text: text.slice(0, CAPTION_TEXT_MAX_CHARS), isFinal, revision }),
      ),
      { topic: CAPTION_TOPIC, reliable: isFinal },
    );
    return id;
  }

  /** Client-visible identity for a draft whose provider item is not known yet. */
  publish.draftId = function draftId(speaker) {
    draftCounter += 1;
    return `${speaker}-draft-${draftCounter}`;
  };

  /**
   * Clear a draft that was abandoned before its words were played. The client
   * replaces the same itemId, and an empty final text makes it render nothing.
   */
  publish.retract = function retract(speaker, itemId) {
    if (!itemId) return;
    const previous = lastByItem.get(itemId);
    const revision = previous ? previous.revision + 1 : 0;
    lastByItem.set(itemId, { text: "", at: Date.now(), revision });
    void ctx.room.localParticipant.publishData(
      encoder.encode(JSON.stringify({ speaker, itemId, text: "", isFinal: true, revision })),
      { topic: CAPTION_TOPIC, reliable: true },
    );
  };

  publish.done = function done() {
    void ctx.room.localParticipant.publishData(
      encoder.encode(JSON.stringify({ done: true })),
      { topic: CAPTION_TOPIC, reliable: true },
    );
  };
  return publish;
}

/**
 * Stable candidate caption id across partial -> final frames. The SDK exposes
 * `event.itemId` (may be null); when it is absent we synthesise one per turn
 * and roll it over only after a final, so every partial of a turn shares an id.
 */
function candidateIdResolver() {
  let counter = 0;
  let active = null;
  let finalSeen = false;
  return (event) => {
    if (typeof event.itemId === "string" && event.itemId.length > 0) {
      active = `candidate-${event.itemId}`;
      finalSeen = Boolean(event.isFinal);
      return active;
    }
    if (!active || finalSeen) {
      active = `candidate-${++counter}`;
      finalSeen = false;
    }
    if (event.isFinal) finalSeen = true;
    return active;
  };
}

/** Guards a `say()` draft against being paired with an unrelated assistant item. */
function relatedText(a, b) {
  return a === b || a.includes(b) || b.includes(a);
}

/* --------------------------- typed turns (FR-SETUP-006) ---------------------- */

/** Bounds a typed planner answer on both wires (browser input and worker parse). */
const TYPED_TURN_MAX_BYTES = 8192;
const CANDIDATE_IDENTITY_PREFIX = "candidate-";

/**
 * Decodes a candidate packet on the typed topic after the room-level
 * authorisation checks shared by every packet type. A packet is only accepted
 * from a minted candidate participant already present in this room: the
 * DataReceived identity must carry the candidate prefix, must be a remote
 * participant (not this agent) and must be known to the room. The payload must
 * be a small JSON object. Every invalid packet returns null, so a malformed
 * frame can never turn into a planner reply or bypass the room's participant
 * authorisation.
 */
function parseCandidatePacket(payload, participant, room = null) {
  const identity = participant?.identity;
  if (typeof identity !== "string" || !identity.startsWith(CANDIDATE_IDENTITY_PREFIX)) return null;
  if (room?.localParticipant?.identity === identity) return null;
  if (room?.remoteParticipants && !room.remoteParticipants.has(identity)) return null;
  if (!(payload instanceof Uint8Array) || payload.length === 0 || payload.length > TYPED_TURN_MAX_BYTES) {
    return null;
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(payload));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Validates one typed-turn data packet. The payload must be a small JSON
 * object with a non-empty string `text`; every other packet (including the
 * discard packet below) returns null, which is what lets an older deployed
 * agent keep running unchanged when the browser sends a discard.
 */
export function parseTypedTurn(payload, participant, room = null) {
  const parsed = parseCandidatePacket(payload, participant, room);
  if (!parsed || typeof parsed.text !== "string") return null;
  const text = parsed.text.trim();
  if (!text || text.length > TYPED_TURN_MAX_CHARS) return null;
  return text;
}

/**
 * Validates one superseded-utterance packet. Packet shape, shared with the
 * browser adapter (`adapters/realtime.ts`):
 *
 *   { "type": "discard-spoken", "itemId": "candidate-..." }
 *
 * `itemId` is the candidate caption item the browser displayed for the voice
 * answer a typed answer replaced. It is optional; without it the worker falls
 * back to the candidate caption it last published in this call. The worker,
 * not the browser, decides what is dropped: it marks the utterance superseded
 * so a later final transcript is neither published nor persisted. Returns
 * `{ itemId }` (possibly null) for a valid packet and null otherwise. An older
 * agent ignores this packet because `parseTypedTurn` requires `text`.
 */
export function parseDiscardSpoken(payload, participant, room = null) {
  const parsed = parseCandidatePacket(payload, participant, room);
  if (!parsed || parsed.type !== "discard-spoken") return null;
  const itemId =
    typeof parsed.itemId === "string" ? parsed.itemId.trim().slice(0, 120) : "";
  return { itemId: itemId || null };
}

/**
 * Remembers which candidate captions a typed answer superseded. Marking is
 * idempotent, and the set is bounded because a discard packet can repeat. A
 * dropped utterance never becomes a caption or a persisted row, while the next
 * utterance keeps its own (different) caption id and commits normally.
 */
export function createSupersededCandidates() {
  const ids = new Set();
  return {
    mark(itemId) {
      if (typeof itemId !== "string" || !itemId) return;
      if (ids.size >= 32) {
        const oldest = ids.values().next().value;
        ids.delete(oldest);
      }
      ids.add(itemId);
    },
    /** True while this caption id belongs to a superseded utterance. */
    drops(itemId) {
      return typeof itemId === "string" && ids.has(itemId);
    },
  };
}

/* ----------------------------- generator role ------------------------------- */

/**
 * How long a candidate final is held before it is published and persisted.
 *
 * A type-over discard and the provider's final transcription travel on
 * different paths: the browser publishes the discard on the typed-turn data
 * topic, while the final arrives from the transcription provider into the
 * worker's session. Either can win. Holding the final for a short, bounded
 * window lets a discard that names this item win even when the final reached
 * the worker first, so a superseded answer is never shown or stored regardless
 * of arrival order. The window adds exactly this much caption latency to
 * candidate finals only (partials stay immediate); 250 ms is small enough to
 * feel live and comfortably covers the browser -> data-packet hop on a normal
 * call. A final that is not superseded is published and persisted when the
 * timer fires.
 */
export const CANDIDATE_FINAL_HOLD_MS = 250;

/**
 * Bounded hold for candidate finals, cancelled by a discard for the same
 * caption id. `isSuppressed` is re-checked when the timer fires because the
 * discard can arrive after the final was scheduled; scheduling an already
 * suppressed id is a no-op. `setTimer`/`clearTimer` are injectable so the hold
 * is unit-testable without real time.
 */
export function createCandidateFinalGate({
  holdMs = CANDIDATE_FINAL_HOLD_MS,
  isSuppressed,
  publishFinal,
  persistFinal,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
}) {
  const pending = new Map();
  function flush(itemId) {
    const held = pending.get(itemId);
    if (held === undefined) return;
    clearTimer(held.timer);
    pending.delete(itemId);
    if (isSuppressed(itemId)) return;
    publishFinal(itemId, held.text);
    persistFinal(itemId, held.text);
  }
  return {
    schedule(itemId, text) {
      if (isSuppressed(itemId)) return;
      const previous = pending.get(itemId);
      if (previous !== undefined) clearTimer(previous.timer);
      const timer = setTimer(() => flush(itemId), holdMs);
      pending.set(itemId, { timer, text });
    },
    cancel(itemId) {
      const held = pending.get(itemId);
      if (held === undefined) return;
      clearTimer(held.timer);
      pending.delete(itemId);
    },
    /** Publish and persist a held final now instead of at hold expiry. */
    flush,
    flushAll() {
      for (const itemId of [...pending.keys()]) flush(itemId);
    },
  };
}

/**
 * Commits candidate partials as finals at the moment the interviewer's reply
 * already exists, instead of waiting for the provider's final transcription.
 *
 * The Google realtime plugin only emits the candidate final when the model's
 * turn completes — seconds after the candidate stopped speaking and after the
 * reply (ConversationItemAdded) was already published and persisted. Left
 * alone, that inversion stacks candidate lines below the reply they provoked
 * and stores the answer after it, attaching it to the wrong assessment unit.
 * So each job flushes the pending candidate partials (same caption id) right
 * before it publishes/persists an assistant line: the client commits the
 * candidate line in its spoken position and the answer is stored before the
 * reply. The provider's late final for a flushed id is then incorporated, not
 * repeated: an identical text is dropped only once the flushed copy
 * actually stored; when that early persist failed, the late final retries
 * it. An extended text (the candidate kept speaking into the same
 * generation) or a rewritten text republishes in place and persists the
 * FULL text — the server upserts the original row by caption id, so
 * storage never keeps a suffix fragment or superseded wording.
 * Publication and persistence success are therefore tracked separately:
 * `text` is what clients were shown, `persistedText` what storage holds.
 * `persistFinal` resolves true only when the text was stored.
 * `isSuppressed` (a typed-answer discard) always wins, even after a flush.
 */
export function createCandidateFinalFlusher({ publishFinal, persistFinal, isSuppressed = () => false }) {
  const pending = new Map(); // itemId -> latest partial text, in spoken order
  // itemId -> { text, persistedText, persistPromise }: text is the latest
  // published final; persistedText the latest full text known stored.
  const flushed = new Map();
  const FLUSHED_CAP = 128;

  function rememberFlushed(itemId, text) {
    flushed.delete(itemId);
    const entry = { text, persistedText: null, persistPromise: null };
    flushed.set(itemId, entry);
    if (flushed.size > FLUSHED_CAP) {
      flushed.delete(flushed.keys().next().value);
    }
    return entry;
  }

  /** Persist the full text; settles entry.persistedText on success. */
  function startPersist(itemId, entry, text) {
    entry.persistPromise = (async () => {
      let ok = false;
      try {
        ok = await persistFinal(itemId, text);
      } catch {
        ok = false;
      }
      if (ok && entry.text === text) entry.persistedText = text;
      return ok;
    })();
    return entry.persistPromise;
  }

  function flushOne(itemId, text) {
    const entry = rememberFlushed(itemId, text);
    publishFinal(itemId, text);
    startPersist(itemId, entry, text);
  }

  /** Handle a transcript arriving for an already-flushed id. True when done. */
  async function incorporateLate(itemId, text) {
    const entry = flushed.get(itemId);
    if (!entry) return false;
    if (isSuppressed(itemId)) return true;
    if (text === entry.text) {
      // Identical late final: a duplicate only when the flushed copy
      // stored. A failed early persist retries here with the full text
      // under the same caption id, so the answer is never lost silently.
      if (entry.persistedText !== text) {
        if (entry.persistPromise) await entry.persistPromise;
        if (entry.persistedText !== text) await startPersist(itemId, entry, text);
      }
      return true;
    }
    if (!text.startsWith(entry.text)) {
      console.warn(`candidate transcript rewritten after flush itemId=${itemId}`);
    }
    // Remember before publishing/persisting so a concurrent late final
    // incorporates against the newest text, never the flushed snapshot.
    entry.text = text;
    flushed.delete(itemId);
    flushed.set(itemId, entry);
    publishFinal(itemId, text);
    await startPersist(itemId, entry, text);
    return true;
  }

  return {
    /** Record the latest partial of an utterance not yet committed. */
    notePartial(itemId, text) {
      if (!itemId || !text) return;
      if (flushed.has(itemId)) {
        void incorporateLate(itemId, text);
        return;
      }
      pending.set(itemId, text);
    },
    /** Publish and persist every pending partial as a final, in spoken order. */
    flushPending() {
      for (const [itemId, text] of [...pending]) {
        pending.delete(itemId);
        if (isSuppressed(itemId)) continue;
        flushOne(itemId, text);
      }
    },
    /**
     * Gate a provider final. Resolves true when the caller should publish
     * and persist it normally; a late final for a flushed id is
     * incorporated here and the caller must do nothing.
     */
    async acceptFinal(itemId, text) {
      if (await incorporateLate(itemId, text)) return false;
      pending.delete(itemId);
      return true;
    },
  };
}

/**
 * Classifies one packet on the typed-turn topic before any side effect.
 *
 * A completion save already in flight owns the typed turn, so a typed answer
 * is dropped then: the browser retries the same answer if the save fails. A
 * discard, however, is not a turn -- it records that a spoken answer was
 * replaced -- so it is applied even while a save runs. If that save fails, the
 * retried typed packet is accepted while the superseded utterance is already
 * marked, which keeps the invariant: either the typed answer is saved and the
 * superseded voice answer is not, or neither is saved. After a successful save
 * (`complete`) the call is over and nothing is applied.
 */
export function classifyTypedTopicPacket({
  payload,
  participant,
  room = null,
  complete = false,
  saving = false,
}) {
  if (complete) return null;
  const discard = parseDiscardSpoken(payload, participant, room);
  if (discard) return { kind: "discard", itemId: discard.itemId };
  if (saving) return null;
  const text = parseTypedTurn(payload, participant, room);
  if (!text) return null;
  return { kind: "typed", text };
}

export async function runGeneratorJob(ctx, meta) {
  const { generationId, workerToken, userName } = meta;
  const apiBase = resolveAppBase(meta);
  if (!generationId || !workerToken) {
    console.error("generator role missing generation capability");
    return;
  }
  const headers = { "content-type": "application/json", [AIMIS_WORKER_TOKEN_HEADER]: workerToken };
  const publish = captionPublisher(ctx);
  const resolveCandidateId = candidateIdResolver();
  // Candidate utterances a typed answer replaced. The caption id is captured on
  // every transcript frame so a discard packet without an id can still name the
  // utterance currently on screen.
  const supersededCandidates = createSupersededCandidates();
  // A candidate final is persisted only once it survived the short hold below.
  // Resolves true only when stored (one retry); the flusher relies on this
  // to tell a stored early final from one it must retry on the late final.
  const persistCandidateCaption = async (text) => {
    const url = `${apiBase}/api/v1/interviews/generation/${encodeURIComponent(generationId)}/worker/caption`;
    const body = JSON.stringify({ speaker: "candidate", text: text.slice(0, CAPTION_TEXT_MAX_CHARS) });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(url, { method: "POST", headers, body });
        if (response.ok) return true;
      } catch {
        // One bounded retry below.
      }
    }
    console.error("candidate caption persist failed");
    return false;
  };
  // Both packet paths are covered: a final that arrives before its discard is
  // cancelled by id, and one that arrives after is refused by `isSuppressed`.
  const candidateFinalGate = createCandidateFinalGate({
    isSuppressed: (itemId) => supersededCandidates.drops(itemId),
    publishFinal: (itemId, text) => publish("candidate", text, true, itemId),
    persistFinal: (_itemId, text) => persistCandidateCaption(text),
  });
  const candidateFlusher = createCandidateFinalFlusher({
    isSuppressed: (itemId) => supersededCandidates.drops(itemId),
    publishFinal: (itemId, text) => publish("candidate", text, true, itemId),
    persistFinal: (_itemId, text) => persistCandidateCaption(text),
  });
  // Commit any spoken answer before the next assistant line goes out, so the
  // provider's late final cannot invert the turn order (see the flusher docs).
  const flushCandidates = () => {
    candidateFlusher.flushPending();
    candidateFinalGate.flushAll();
  };
  let lastCandidateCaptionId = null;
  let speaking = false;
  // A draft whose final (ConversationItemAdded) has not arrived yet. There is
  // at most one in flight because say() awaits playout.
  let pendingSay = null;
  // Completion is owned by code, not by the model. The planner may call the
  // submit tool several times; only the first successful save may speak the
  // closing line, signal done and shut the session down.
  let completion = null;
  let inFlight = null;
  // Stable ids for typed candidate captions (no provider item id exists).
  let typedTurnCounter = 0;

  const say = async (text) => {
    if (!text) return;
    flushCandidates();
    speaking = true;
    // We already know the exact words, so stream them immediately as a draft.
    // The matching ConversationItemAdded below promotes the same itemId to
    // final; the fallback in `finally` covers providers that do not emit one.
    const id = publish.draftId("agent");
    pendingSay = { id, text };
    publish("agent", text, false, id);
    let handle;
    try {
      handle = session.generateReply({
        instructions: `Speak exactly these words to the candidate: "${text}". Do not answer, paraphrase, add anything, or repeat an earlier user message.`,
      });
      await handle.waitForPlayout();
    } finally {
      speaking = false;
      if (pendingSay?.id === id) {
        pendingSay = null;
        // waitForPlayout() also resolves for interrupted or failed speech. Only
        // promote the draft to the full text when playout actually succeeded
        // and no matching assistant conversation item arrived; otherwise the
        // words were never delivered, so clear the draft instead.
        let abandoned = true;
        if (handle) {
          try {
            abandoned = Boolean(handle.interrupted || handle.exception());
          } catch {
            // exception() throws until the handle is done; an unfinished
            // handle cannot establish successful playout.
            abandoned = true;
          }
        }
        if (abandoned) publish.retract("agent", id);
        else publish("agent", text, true, id);
      }
    }
  };

  const submitInterviewConfig = tool({
    name: "submit_interview_config",
    description: "Submit all six gathered values once all questions have been answered. Call exactly once.",
    parameters: TOOL_PARAMETERS,
    execute: async (answers) => {
      // Idempotent: a second tool call (the model sometimes repeats it) gets
      // the cached result and never re-announces the closing line or shuts
      // down twice. Concurrent calls share the same in-flight save.
      if (completion?.ok) return completion;
      if (inFlight) return inFlight;

      inFlight = (async () => {
        try {
          const response = await fetch(
            `${apiBase}/api/v1/interviews/generation/${encodeURIComponent(generationId)}/worker/complete`,
            { method: "POST", headers, body: JSON.stringify(answers) },
          );
          const body = await response.json().catch(() => null);
          if (!response.ok) throw new Error(body?.error?.message ?? "generation failed");
        } catch (error) {
          console.error("generation failed", error instanceof Error ? error.message : "unknown");
          // A failed save keeps the session alive so the candidate can retry.
          await say("I could not save your interview. Please try again.").catch(() => undefined);
          completion = { ok: false };
          return completion;
        }

        completion = { ok: true };
        try {
          // say() awaits playout, so the line is heard before we signal done.
          await say(closingLine());
        } catch (error) {
          // A TTS/network failure after a successful save must not strand the
          // call in silence — the interview already exists.
          console.error("closing line failed", error instanceof Error ? error.message : "unknown");
        }
        publish.done();
        // No extra wait: a delay here gives the model room to generate another
        // line ("I am double checking...") after the tool result.
        ctx.shutdown("generation finished");
        return completion;
      })();

      try {
        return await inFlight;
      } finally {
        inFlight = null;
      }
    },
  });

  const session = sessionFor(buildPlannerInstructions(userName));
  session.on(voice.AgentSessionEventTypes.UserInputTranscribed, async (event) => {
    const text = String(event.transcript ?? "").trim();
    if (!text) return;
    const captionItemId = resolveCandidateId(event);
    lastCandidateCaptionId = captionItemId;
    // A typed answer replaced this utterance. Suppress both its later partials
    // (so cleared words cannot reappear) and its final (so nothing is stored).
    // The resolver still advanced above, so the next utterance gets a new id.
    if (supersededCandidates.drops(captionItemId)) {
      // Release a final that was already scheduled before the discard landed.
      candidateFinalGate.cancel(captionItemId);
      return;
    }
    // Publish partials immediately. A final is held briefly so a discard that
    // names this id can still win the race (see CANDIDATE_FINAL_HOLD_MS).
    if (event.isFinal) {
      // A final for an id the flusher already committed is the provider's late
      // duplicate; the flusher incorporates it. Anything else takes the hold.
      if (await candidateFlusher.acceptFinal(captionItemId, text)) {
        candidateFinalGate.schedule(captionItemId, text);
      }
    } else {
      candidateFlusher.notePartial(captionItemId, text);
      publish("candidate", text, false, captionItemId);
    }
  });
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
    if (event.item?.role !== "assistant") return;
    flushCandidates();
    const text = itemText(event.item.content);
    if (!text) return;
    if (pendingSay && relatedText(text, pendingSay.text)) {
      // The final for the say() draft — reuse its id so the client replaces
      // the draft in place, and never publish a second final for this turn.
      const { id } = pendingSay;
      pendingSay = null;
      publish("agent", text, true, id);
      return;
    }
    // An assistant item not produced by say() (e.g. a tool reply): only
    // publish when no scripted speech is in flight, to avoid duplicates.
    if (!speaking) {
      publish("agent", text, true, String(event.item?.id ?? publish.draftId("agent")));
    }
  });

  await session.start({
    agent: new voice.Agent({ instructions: buildPlannerInstructions(userName), tools: [submitInterviewConfig] }),
    room: ctx.room,
  });

  // Typed planning runs through the same session as speech. After a successful
  // save there is nothing left to plan, and a save already in flight owns the
  // turn, so both cases ignore late typed packets.
  ctx.room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
    if (topic !== TYPED_TURN_TOPIC) return;
    // A discard is applied even while a save runs (see the classifier): it
    // records intent, so a failed save that is retried cannot let the replaced
    // utterance's late final through. A typed answer still waits for the save.
    const decision = classifyTypedTopicPacket({
      payload,
      participant,
      room: ctx.room,
      complete: Boolean(completion?.ok),
      saving: Boolean(inFlight),
    });
    if (!decision) return;
    // The browser announces that a typed answer replaced a buffered spoken one
    // on the same topic; the worker alone decides what to drop. Mark and
    // return, so the packet is never mistaken for typed answer text.
    if (decision.kind === "discard") {
      const itemId = decision.itemId ?? lastCandidateCaptionId;
      if (itemId) candidateFinalGate.cancel(itemId);
      supersededCandidates.mark(itemId);
      return;
    }
    const text = decision.text;
    const id = `candidate-typed-${++typedTurnCounter}`;
    // Use the candidate caption wire of the spoken path so the client panel
    // and the persisted generation transcript see the same final line.
    publish("candidate", text, true, id);
    persistCandidateCaption(text);
    // Public SDK API: treat the typed text as this turn's user input.
    session.generateReply({ userInput: text });
  });

  await say(greeting(userName));
}

/* ----------------------------- interviewer role ----------------------------- */

export async function runInterviewerJob(ctx, meta) {
  const publish = captionPublisher(ctx);
  const resolveCandidateId = candidateIdResolver();
  const apiBase = resolveAppBase(meta);
  if (!meta.realtime?.modelId || !meta.realtime?.apiKey) {
    throw new Error("The interview dispatch is missing its realtime agent configuration.");
  }
  const session = sessionFor(buildInstructions(meta), meta.realtime);
  let queue = Promise.resolve();
  let lineCounter = 0;

  // Resolves true only when the line stored (bounded retry on the same
  // client id). A caption id makes the client id stable per line, so a
  // correction persist targets the same row instead of a new one.
  const persist = (speaker, text, createdAt, captionItemId) => {
    if (!meta.inviteToken || !text) return Promise.resolve(false);
    const clientId = captionItemId
      ? `lk-${String(captionItemId).slice(0, 90)}`
      : `lk-${createdAt || Date.now()}-${speaker}-${++lineCounter}`;
    const body = {
      messages: [
        {
          speaker,
          content: text,
          clientId,
          // The caption frame identity; the column caps at 120 characters.
          captionItemId: captionItemId ? String(captionItemId).slice(0, 120) : undefined,
        },
      ],
    };
    const url = `${apiBase}/api/v1/interviews/invitations/${encodeURIComponent(meta.inviteToken)}/realtime/transcript`;
    queue = queue.then(async () => {
      let status = "network_error";
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          status = String(response.status);
          if (response.ok) return true;
        } catch {
          // retry once with the same client id
        }
      }
      console.error(`transcript persist failed clientId=${clientId} status=${status}`);
      return false;
    });
    return queue;
  };

  const candidateFlusher = createCandidateFinalFlusher({
    publishFinal: (itemId, text) => publish("candidate", text, true, itemId),
    persistFinal: (itemId, text) => persist("candidate", text, undefined, itemId),
  });
  session.on(voice.AgentSessionEventTypes.UserInputTranscribed, async (event) => {
    const text = String(event.transcript ?? "").trim();
    if (!text) return;
    // Stream partials now; only the final is persisted to the transcript.
    const captionItemId = resolveCandidateId(event);
    if (event.isFinal) {
      // The provider's final arrives after the reply it provoked. When the
      // flusher already committed this utterance ahead of that reply, it
      // incorporates the late final instead of a duplicate publish+persist.
      if (await candidateFlusher.acceptFinal(captionItemId, text)) {
        publish("candidate", text, true, captionItemId);
        persist("candidate", text, undefined, captionItemId);
      }
    } else {
      candidateFlusher.notePartial(captionItemId, text);
      publish("candidate", text, false, captionItemId);
    }
  });
  session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (event) => {
    if (event.item?.role !== "assistant") return;
    // Store and show the candidate's answer before the reply it provoked, so
    // transcript order and assessment-unit pairing stay chronological even
    // though the provider's candidate final only arrives at turnComplete.
    candidateFlusher.flushPending();
    const text = itemText(event.item.content);
    if (!text) return;
    // The interviewer's words are model-generated, so the first public point
    // at which we know them is the final item. The SDK's incremental output
    // transcription is only exposed through internal APIs, which we do not use.
    const captionItemId = String(event.item?.id ?? publish.draftId("agent"));
    publish("agent", text, true, captionItemId);
    persist("interviewer", text, event.createdAt, captionItemId);
  });

  await session.start({ agent: new voice.Agent({ instructions: buildInstructions(meta) }), room: ctx.room });
  await session.generateReply({ instructions: buildOpeningPrompt(meta) });
}

/* --------------------------------- entry ----------------------------------- */

/** Defaults to interviewer so malformed/legacy metadata still serves a call. */
export function roleForMetadata(meta) {
  return meta?.role === "generator" ? "generator" : "interviewer";
}

export default defineAgent({
  entry: async (ctx) => {
    let meta = {};
    try {
      meta = JSON.parse(ctx.job?.metadata ?? "{}");
    } catch {
      meta = {};
    }
    if (roleForMetadata(meta) === "generator") await runGeneratorJob(ctx, meta);
    else await runInterviewerJob(ctx, meta);
  },
});

if (process.env.AIMIS_AGENT_DISABLE_CLI !== "1") {
  cli.runApp(new WorkerOptions({ agent: fileURLToPath(import.meta.url), agentName: AGENT_NAME }));
}
