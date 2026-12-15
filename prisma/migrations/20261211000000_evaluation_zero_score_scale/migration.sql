-- Widen the evaluation score domain from 1-5 to 0-5.
--
-- 0 is a legitimate outcome, not malformed scorer output: a candidate who
-- answers "I don't know" has no assessable content for that criterion. The
-- previous 1-5 floor forced the scorer to either invent merit or fail the whole
-- report, so an interview where the candidate could not answer produced no
-- feedback at all. Feedback must always be generated.
--
-- 5 remains the ceiling: the agreed scale is anchored at 5 (see
-- src/lib/evaluation/rubric.ts SCORE_ANCHORS). Only the floor moves.
--
-- Forward-only: relaxation of existing CHECK constraints, no data rewrite. No
-- existing row stores a value below 1, so the wider domain validates them all.

ALTER TABLE "interview_evaluation"
  DROP CONSTRAINT "interview_evaluation_overall_score_range_chk";
ALTER TABLE "interview_evaluation"
  ADD CONSTRAINT "interview_evaluation_overall_score_range_chk"
  CHECK ("overall_score" IS NULL OR ("overall_score" >= 0 AND "overall_score" <= 5));

ALTER TABLE "answer_evaluation"
  DROP CONSTRAINT "answer_evaluation_overall_score_range_chk";
ALTER TABLE "answer_evaluation"
  ADD CONSTRAINT "answer_evaluation_overall_score_range_chk"
  CHECK ("overall_score" >= 0 AND "overall_score" <= 5);

-- max_score stays 1-5: it records the scale's ceiling (always 5), not a
-- candidate result, so 0 is not meaningful there.
ALTER TABLE "evaluation_criterion_score"
  DROP CONSTRAINT "evaluation_criterion_score_value_range_chk";
ALTER TABLE "evaluation_criterion_score"
  ADD CONSTRAINT "evaluation_criterion_score_value_range_chk"
  CHECK ("score_value" >= 0 AND "score_value" <= 5);
