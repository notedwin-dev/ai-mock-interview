import { z } from "zod";
import { EVALUATION_CRITERIA } from "./rubric";

const criterionCodeSchema = z.enum(
  EVALUATION_CRITERIA.map((criterion) => criterion.code) as [
    (typeof EVALUATION_CRITERIA)[number]["code"],
    ...(typeof EVALUATION_CRITERIA)[number]["code"][],
  ],
);

/**
 * Criterion scores are integers on the 0–5 scale. 0 is a real outcome, not a
 * malformed value: an answer like "I don't know" has no assessable content, so
 * the scorer must be able to say so. Feedback generation must never fail just
 * because a candidate could not answer — that is exactly when feedback matters
 * most. Scores above 5 remain invalid (out of the agreed scale).
 */
export const criterionScoreSchema = z
  .object({
    criterionCode: criterionCodeSchema,
    score: z.number().int().min(0).max(5),
    evidence: z.string().min(1).max(1200),
    rationale: z.string().min(1).max(800),
  })
  .strict();

// Keep this a plain ZodObject: the AI SDK's structured-output bridge does not
// accept ZodEffects (superRefine/transform). Criterion uniqueness is validated
// in the evaluation service before any row is written.
export const unitEvaluationSchema = z
  .object({
    unitNumber: z.number().int().positive(),
    feedback: z.string().min(1).max(4000),
    recommendedAnswer: z.string().min(1).max(4000),
    // An unanswered unit has no strength to report; an empty list is valid.
    // Improvement areas stay non-empty because there is always something to
    // learn, even when the answer was a non-answer.
    strengths: z.array(z.string().min(1).max(400)).max(6),
    improvementAreas: z.array(z.string().min(1).max(400)).min(1).max(6),
    criteria: z.array(criterionScoreSchema).length(EVALUATION_CRITERIA.length),
  })
  .strict();

export const evaluationReportSchema = z
  .object({
    interviewSummary: z.string().min(1).max(4000),
    // Empty when the candidate showed no genuine strength; the summary and the
    // improvement areas still carry the report. Never a reason to fail closed.
    strengths: z.array(z.string().min(1).max(400)).max(8),
    improvementAreas: z.array(z.string().min(1).max(400)).min(1).max(8),
    units: z.array(unitEvaluationSchema).min(1).max(20),
  })
  .strict();

export type CriterionScore = z.infer<typeof criterionScoreSchema>;
export type UnitEvaluation = z.infer<typeof unitEvaluationSchema>;
export type EvaluationReport = z.infer<typeof evaluationReportSchema>;
