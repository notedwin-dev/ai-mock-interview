/**
 * Conversation contract: the single description of what a voice conversation
 * does, independent of who provides speech, language or audio.
 *
 * Both surfaces (the interview planner and the mock interview room) and both
 * transports (composed ASR+LLM+TTS and realtime speech-to-speech) implement
 * this contract. A provider difference must never appear here: if a provider
 * cannot express an event, that is an adapter bug, not a UI branch.
 */

export type ConversationKind = "planner" | "interviewer";

/** Where a committed answer came from. Muting submits buffered voice text. */
export type TurnSource = "voice" | "typed";

export type ConversationStatus =
  | "idle"
  | "connecting"
  | "ready"
  | "listening"
  | "thinking"
  | "speaking"
  | "finishing"
  | "done"
  | "error";

/** One rendered line of the conversation. Realtime and composed both emit these. */
export interface ConversationLine {
  speaker: "candidate" | "interviewer";
  text: string;
  /** Stable identity from the transport (caption item id, message id). */
  itemId?: string;
  /** A partial line may still be revised; a final one may not. */
  final: boolean;
}

export interface ConversationErrorInfo {
  code: string;
  message: string;
  retryable: boolean;
}

/**
 * Everything a surface can observe. Ordered as it happens; adapters must emit
 * the same sequence for the same scripted conversation whichever provider is
 * underneath.
 */
export type ConversationEvent =
  | { type: "status"; status: ConversationStatus }
  | { type: "opening"; text: string }
  | { type: "caption"; speaker: ConversationLine["speaker"]; text: string; itemId?: string; final: boolean }
  /**
   * The provider retracted a line it had already streamed (SMART transcription
   * does this). The line is removed, never replaced by a fallback line.
   */
  | { type: "retract"; speaker: ConversationLine["speaker"]; itemId: string }
  | { type: "reply"; text: string; itemId?: string }
  | { type: "speaking"; speaking: boolean }
  | {
      type: "turnCommitted";
      text: string;
      source: TurnSource;
      /**
       * Identity of this submission when the caller has one (a turn id, a
       * request id). Replays of the same id are dropped; two genuine answers
       * with the same words stay distinct. Without an id the reducer can only
       * dedupe identical text from the same source, which loses a real repeat.
       */
      id?: string;
    }
  | { type: "readyToFinish" }
  | { type: "done" }
  | { type: "error"; error: ConversationErrorInfo };

/**
 * Transport port. The only place that knows about providers, sockets, LiveKit
 * rooms, SSE or HTTP routes.
 *
 * Rules every adapter must honour:
 * - `commitTurn` posts exactly once per committed answer. A replay of the same
 *   submission must not produce a second answer; a later, genuinely repeated
 *   answer ("Yes" said twice) is a new submission and must post again, so the
 *   adapter dedupes an in-flight submission, never a text for the whole call.
 * - `flushSpoken` commits the words already delivered by the provider and
 *   resolves when they are posted; it must not clear or park them.
 * - `setMic(false)` stops capture only. Committing is the hook's decision,
 *   because muting submits what was said.
 * - Events are delivered in order; `subscribe` is additive and returns an
 *   unsubscribe function.
 */
/** Extra instruction for {@link ConversationAdapter.setMic}. */
export interface MicOptions {
  /**
   * Drop buffered voice text instead of committing it. Set when a typed answer
   * replaced the buffered voice answer, so muting afterwards must not post the
   * words the candidate already replaced.
   */
  discardSpoken?: boolean;
}

export interface ConversationAdapter {
  readonly kind: ConversationKind;
  /**
   * Opens the call. The greeting and the ready-pause decision travel with the
   * call so the adapter never has to guess content or be constructed with it.
   */
  start(input: ConversationStart): Promise<void>;
  commitTurn(text: string, source: TurnSource): Promise<void>;
  flushSpoken(): Promise<void>;
  /**
   * Starts or stops capture. `options.discardSpoken` means the buffered voice
   * answer was replaced by a typed one: stop capture and drop those words
   * instead of committing them, so a later mute cannot resurrect them.
   */
  setMic(on: boolean, options?: MicOptions): Promise<void>;
  /**
   * Ends the call and speaks `closing` as the last turn. The caller passes the
   * sentence only after `script.complete()` resolved, so a failed save cannot
   * be announced as done.
   */
  finish(closing: string): Promise<void>;
  subscribe(listener: (event: ConversationEvent) => void): () => void;
  dispose(): Promise<void>;
}

/** First-turn input: content and the ready question, no provider detail. */
export interface ConversationStart {
  candidateName: string | null;
  greeting: string;
  asksReady: boolean;
}

/**
 * What distinguishes a planner from an interviewer. Everything here is
 * content and the completion action; nothing here changes how the
 * conversation behaves.
 */
export interface ConversationScript {
  readonly kind: ConversationKind;
  /** Spoken once, before the first question, by whoever opens the call. */
  greeting(candidateName: string | null): string;
  /** True when the transport asks the candidate whether they are ready first. */
  readonly asksReady: boolean;
  /** Spoken after the conversation is committed. */
  readonly closing: string;
  /** Called once when the conversation is complete; owns persistence. */
  complete(): Promise<void>;
}

/**
 * Version of the adapter/script shape. v2 added `start(input)` and
 * `finish(closing)`; v3 added identified `turnCommitted` and `retract`; v4 adds
 * `setMic(on, { discardSpoken })` so a typed answer can replace a buffered
 * voice answer without a later mute resurrecting it.
 */
export const CONVERSATION_CONTRACT_VERSION = 4;
