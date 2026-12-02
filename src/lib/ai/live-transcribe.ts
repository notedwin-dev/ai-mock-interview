/**
 * Streaming ASR for Google's `gemini-3.5-transcribe-live` via the Gemini Live
 * WebSocket API. The exact configured model id is preserved and the credential
 * is used only for the outbound socket — never returned to the client.
 *
 * This is the preferred custom-path ASR mode when the candidate configures a
 * Google preset serving a live-transcribe model. Providers/models without a
 * streaming endpoint keep using the batch `/v1beta/interactions` adapter in
 * `asr.ts`.
 */
import type { AsrRoute } from "./asr";

export interface LiveTranscriptionSession {
  /** Send 16 kHz 16-bit mono PCM, base64 encoded. Only accepted when ready. */
  sendAudio(base64Pcm: string): void;
  /** Signal end of the current utterance so the provider flushes its transcript. */
  endAudioStream(): void;
  close(): void;
  readonly closed: boolean;
  /** True only after the provider acknowledged setup with `setupComplete`. */
  readonly ready: boolean;
}

interface LiveCallbacks {
  /** Cumulative interim hypothesis while the candidate is still speaking. */
  onPartial?(text: string): void;
  onTranscript(text: string): void;
  onError(message: string): void;
  onClose(): void;
  /** Fired once, after the provider accepts audio. */
  onReady?(): void;
  /** Fired when the provider reports a completed turn (final transcript). */
  onFinal?(): void;
}

// Must match the probe's endpoint exactly. The service and method are joined
// by a DOT, not a slash — a slash 404s the handshake and leaves the candidate
// with no live ASR. See https://ai.google.dev/gemini-api/docs/live-api/get-started-websocket
const LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

/**
 * Patient turn detection for the custom interview path. END_SENSITIVITY_LOW
 * ends speech less often, and 2000 ms of silence gives a candidate room to
 * think between sentences instead of being cut off mid-answer. This is the
 * provider's own VAD, not a client-side silence detector; no language is
 * pinned, so the provider still auto-detects.
 */
const LIVE_REALTIME_INPUT_CONFIG = {
  automaticActivityDetection: {
    endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
    silenceDurationMs: 2000,
  },
};
/** True when the configured ASR model is a Gemini Live transcription model. */
export function isLiveTranscribeModel(modelId: string): boolean {
  return modelId.includes("transcribe-live");
}

/**
 * Only a Google preset serving a live-transcribe model may use this bridge —
 * it always dials Google's endpoint. Custom routes carry a credential for a
 * different provider, so passing them here would silently switch providers.
 */
export function isLiveTranscribeRoute(route: {
  providerName: string;
  providerType: string;
  modelId: string;
}): boolean {
  return (
    route.providerType === "preset" &&
    route.providerName === "google" &&
    isLiveTranscribeModel(route.modelId)
  );
}

function modelName(modelId: string): string {
  return modelId.startsWith("models/") ? modelId : `models/${modelId}`;
}

/**
 * Open a Live API session for transcription-only. The browser never speaks to
 * Google directly; audio is relayed through the app route, so the key stays
 * server-side. Node 22 provides a global WebSocket.
 */
export function openLiveTranscription(
  route: AsrRoute,
  callbacks: LiveCallbacks,
): LiveTranscriptionSession {
  const url = `${LIVE_ENDPOINT}?key=${encodeURIComponent(route.apiKey)}`;
  const socket = new WebSocket(url);
  let closed = false;
  let ready = false;

  // The setup frame must go out before setupComplete; every subsequent frame
  // is gated on readiness so audio is never silently dropped mid-connection.
  const rawSend = (value: unknown) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(value));
    } catch {
      /* socket closed between the state check and send */
    }
  };
  const send = (value: unknown) => {
    if (!ready || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(value));
    } catch {
      /* socket closed between the state check and send */
    }
  };

  socket.addEventListener("open", () => {
    rawSend({
      setup: {
        model: modelName(route.modelId),
        generationConfig: { responseModalities: ["TEXT"] },
        realtimeInputConfig: LIVE_REALTIME_INPUT_CONFIG,
        // SMART returns the cumulative transcript for the whole session, not
        // one utterance. The route subtracts the already-seen prefix before a
        // final becomes an answer; without that, the second committed answer
        // repeats the first. See the two-answer probe in scripts/probes.
        inputAudioTranscription: { mode: "SMART" },
      },
    });
  });

  // Node 22's built-in WebSocket delivers text frames as Blob/ArrayBuffer,
  // not strings. Parsing only strings silently dropped `setupComplete`, so the
  // bridge never announced readiness and the room timed out waiting for it.
  // Frames are processed through an ordered promise chain so an async Blob
  // read cannot reorder transcription frames.
  let processing: Promise<void> = Promise.resolve();
  socket.addEventListener("message", (event: MessageEvent<unknown>) => {
    processing = processing.then(async () => {
      try {
        // `close()` can land while an earlier frame is still decoding: nothing
        // from a closed session may mark it ready or publish a transcript.
        if (closed) return;
        let raw = event.data;
        if (raw instanceof Blob) raw = await raw.text();
        else if (raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);
        if (closed) return;
        const message = JSON.parse(typeof raw === "string" ? raw : "") as {
          setupComplete?: unknown;
          serverContent?: {
            inputTranscription?: { text?: string; finished?: boolean };
            interimInputTranscription?: { text?: string };
            turnComplete?: boolean;
            generationComplete?: boolean;
          };
        };
        if (!ready && message.setupComplete !== undefined) {
          ready = true;
          callbacks.onReady?.();
        }
        // Interim hypotheses are cumulative for the current turn — publish
        // them as a live draft that replaces the previous one, not as lines.
        const partial = message.serverContent?.interimInputTranscription?.text;
        if (partial?.trim()) callbacks.onPartial?.(partial.trim());
        const transcription = message.serverContent?.inputTranscription;
        if (transcription?.text?.trim()) callbacks.onTranscript(transcription.text.trim());
        // `finished` is the input-side utterance boundary; `turnComplete` and
        // `generationComplete` are the fallbacks for provider frames that do
        // not carry it (the Live Transcription guide treats
        // `generationComplete` as the turn-completion signal). The bridge
        // debounces all of them so one utterance produces one final transcript.
        if (
          transcription?.finished === true ||
          message.serverContent?.turnComplete ||
          message.serverContent?.generationComplete
        ) {
          callbacks.onFinal?.();
        }
      } catch {
        // Ignore malformed provider frames; the session stays usable.
      }
    });
  });

  socket.addEventListener("error", () => {
    callbacks.onError("The live transcription provider could not be reached.");
  });

  socket.addEventListener("close", () => {
    closed = true;
    ready = false;
    callbacks.onClose();
  });

  return {
    sendAudio(base64Pcm: string) {
      send({ realtimeInput: { audio: { data: base64Pcm, mimeType: "audio/pcm;rate=16000" } } });
    },
    endAudioStream() {
      send({ realtimeInput: { audioStreamEnd: true } });
    },
    close() {
      if (closed) return;
      closed = true;
      ready = false;
      socket.close();
    },
    get closed() {
      return closed;
    },
    get ready() {
      return ready;
    },
  };
}
