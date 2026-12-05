-- Round-8 review fixes (data integrity).
--
-- 1. Durable terminal decision: an interviewer reply records whether it ended
--    the interview, so a retry after a restart replays the decision instead of
--    re-inferring it from a transcript that has since moved on. NULL keeps the
--    legacy inference for rows written before this column existed.
--
-- 2. DB-backed per-session turn lease: `turn_token` identifies the turn that
--    currently owns the interview and `turn_started_at` bounds it to a
--    120-second TTL. A stale turn is fenced from appending a reply or
--    completing after a newer turn takes the lease over.
ALTER TABLE "conversation_message"
    ADD COLUMN "terminal_decision" BOOLEAN;

ALTER TABLE "interview_session"
    ADD COLUMN "turn_token" VARCHAR(64),
    ADD COLUMN "turn_started_at" TIMESTAMPTZ(6);
