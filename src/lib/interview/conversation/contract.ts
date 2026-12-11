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
  /**
   * The finalized transcript of a spoken answer that was already transcribed
   * but could not be saved. A transport that owns the microphone (composed)
   * has this text and must not lose it when the submission fails; a transport
   * that has no browser-side transcript (realtime voice) omits it.
   *
   * It is a copy for the room to show, never a retry payload: the answer is
   * reported once and never resent, so this text is not routed back through
   * the submission path.
   */
  unsavedText?: string;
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
 * - `setMic(false)` is mute, and mute submits: it commits what the candidate
 *   said, or resends an answer an earlier failed submission still owes.
 * - `stopCapture` is the stop-only operation. It releases provider capture and
 *   posts nothing and retries nothing, so completion can release the
 *   microphone without a turn landing after the save started.
 * - `discardSpoken` closes the utterance that is currently buffered and throws
 *   those words away, leaving capture open. The hook calls it at the moment a
 *   typed answer replaces buffered voice, so speech the candidate starts after
 *   typing is still captured and still submits.
 * - Events are delivered in order; `subscribe` is additive and returns an
 *   unsubscribe function.
 */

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
   * Starts capture, or mutes. Muting submits: the buffered answer is posted, or
   * an answer an earlier failed submission still owns is resent with its
   * original identity. Use `stopCapture` when nothing may be posted.
   */
  setMic(on: boolean): Promise<void>;
  /**
   * Stops provider capture without posting or retrying a turn. Completion
   * calls this before saving so a turn cannot land after the save started.
   * Safe to call when capture is not running.
   *
   * It does not cancel work that is already in flight. A submission that is
   * already being sent still completes, and in the realtime room a final the
   * worker already holds may still be published and stored. Stop-only does not
   * mean "unsend"; a caller that must exclude those turns has to enforce it
   * separately (the realtime adapter's `discardSpoken` is the closest tool).
   */
  stopCapture(): Promise<void>;
  /**
   * Drops the words currently buffered for this answer without committing
   * them, leaving capture open. Called when a typed answer replaces buffered
   * voice; speech captured after that point is a new answer and still submits.
   *
   * `itemId` names the utterance the candidate can see on screen. The hook
   * passes it because it, not the adapter, decides which caption is visible: a
   * held final can be replaced by a newer partial, and the adapter's own
   * "latest caption" would then name the wrong one. Without it an adapter falls
   * back to its own most recent caption, which is only correct when no later
   * frame was held back.
   *
   * An adapter may ignore `itemId`: the composed adapter buffers one provider
   * stream, so a discard drops that whole buffer rather than a single
   * utterance. Callers must not assume per-utterance discard is shared.
   *
   * The result says whether capture is listening again afterwards. The hook
   * must not infer that from an error code: a provider that fails silently, or
   * one whose microphone never stopped, would both look the same otherwise.
   */
  discardSpoken(itemId?: string): Promise<DiscardResult>;
  /**
   * Ends the call and speaks `closing` as the last turn. The caller passes the
   * sentence only after `script.complete()` resolved, so a failed save cannot
   * be announced as done.
   */
  finish(closing: string): Promise<void>;
  subscribe(listener: (event: ConversationEvent) => void): () => void;
  dispose(): Promise<void>;
}

/**
 * What a discard did to capture. `resumed` is true only when speech captured
 * after this call will reach the provider.
 */
export interface DiscardResult {
  resumed: boolean;
}

/** First-turn input: content and the ready question, no provider detail. */
export interface ConversationStart {  candidateName: string | null;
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
 * `finish(closing)`; v3 added identified `turnCommitted` and `retract`; v4 added
 * a way to drop a superseded voice answer; v5 replaces that flag with the two
 * explicit operations the hook actually needs - `stopCapture` (stop only, for
 * completion) and `discardSpoken` (drop this answer, keep listening); v6 has
 * `discardSpoken` report whether capture actually resumed, so the hook stops
 * inferring microphone state from an error code; v7 lets the hook name the
 * utterance it has on screen, because a held final can be replaced by a newer
 * partial and only the hook knows which one the candidate sees; v8 lets an
 * error carry `unsavedText`, the finalized voice transcript that was spoken but
 * could not be saved, so the room can show the candidate's words instead of
 * losing them (it is not a retry payload).
 */
export const CONVERSATION_CONTRACT_VERSION = 8;
