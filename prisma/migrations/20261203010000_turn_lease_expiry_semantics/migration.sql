-- Clarify the turn-lease expiry contract in the database documentation.
--
-- A `turn_started_at` older than 120 seconds makes the lease ELIGIBLE for
-- takeover; it does not automatically revoke the current owner. `turn_token`
-- remains authoritative, and the owner may renew it (advancing
-- `turn_started_at`) or keep authorizing fenced writes until another turn
-- replaces the token. Replacement is what fences the former holder out.
COMMENT ON COLUMN "interview_session"."turn_token" IS
  'Current DB turn lease owner. Authoritative until another turn replaces it; replacement fences the former holder out of every write.';

COMMENT ON COLUMN "interview_session"."turn_started_at" IS
  'Last renewal of the turn lease. Older than 120 seconds makes the lease eligible for takeover, not automatically lost.';
