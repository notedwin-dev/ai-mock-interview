/**
 * Raised by `RoomStore.openUnit` when the (session, unit number) pair is already
 * claimed by another turn, and by `appendInterviewerWithNewUnit` when another
 * turn already stored the primary question the caller generated from. It is the
 * ONLY failure the room turn treats as a concurrency conflict — every other
 * store failure propagates unchanged.
 */
export class UnitConflictError extends Error {
  constructor() {
    super("The assessment unit is already owned by another turn.");
    this.name = "UnitConflictError";
  }
}

/**
 * Raised when a turn tries to write after another turn took the session's turn
 * lease over (for example because its own lease expired). The room maps it to
 * `turn_pending`, which asks the client to retry instead of writing into a
 * transcript that already belongs to a newer turn.
 */
export class TurnLeaseLostError extends Error {
  constructor() {
    super("Another turn owns the interview session.");
    this.name = "TurnLeaseLostError";
  }
}

/**
 * Raised by `appendInterviewer*` when the candidate row the reply answers was
 * rolled back by a newer turn before the reply could be stored. The room maps
 * it to `invalid_state` and throws; no transcript is returned. This is distinct
 * from an already-stored reply, which is replayed from its durable key instead
 * of being treated as a rolled-back candidate.
 */
export class CandidateRolledBackError extends Error {
  constructor() {
    super("The candidate turn was rolled back by a newer turn.");
    this.name = "CandidateRolledBackError";
  }
}
