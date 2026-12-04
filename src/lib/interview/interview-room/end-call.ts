/**
 * End-of-interview teardown decision, kept free of React and audio objects so
 * the one behaviour that regressed can be unit-tested: a server `endCall`
 * closes the interview AFTER the closing interviewer reply, while the
 * candidate's own End button stops everything immediately.
 */

export type EndCallInitiator = "server" | "user";

export interface EndCallPlan {
  /** Capture always stops when the interview ends. */
  releaseCapture: boolean;
  /** Cut the in-flight interviewer reply now (user End only). */
  stopPlayback: boolean;
  /** Defer the ended UI until the just-started closing reply finishes. */
  waitForReply: boolean;
}

export function endCallPlan(initiator: EndCallInitiator): EndCallPlan {
  if (initiator === "user") {
    return { releaseCapture: true, stopPlayback: true, waitForReply: false };
  }
  return { releaseCapture: true, stopPlayback: false, waitForReply: true };
}

/**
 * The ended state may only replace the room once a plan that waits for the
 * reply has actually finished it. A user End never waits.
 */
export function canShowEndedState(plan: EndCallPlan, replyFinished: boolean): boolean {
  return !plan.waitForReply || replyFinished;
}
