import { z } from "zod";
import { EVALUATION_CRITERIA } from "./rubric";

const criterionCodeSchema = z.enum(
  EVALUATION_CRITERIA.map((criterion) => criterion.code) as [
    (typeof EVALUATION_CRITERIA)[number]["code"],
    ...(typeof EVALUATION_CRITERIA)[number]["code"][],
  ],
);

export const criterionScoreSchema = z
  .object({
    criterionCode: criterionCodeSchema,
    score: z.number().int().min(1).max(5),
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
    strengths: z.array(z.string().min(1).max(400)).min(1).max(6),
    improvementAreas: z.array(z.string().min(1).max(400)).min(1).max(6),
    criteria: z.array(criterionScoreSchema).length(EVALUATION_CRITERIA.length),
  })
  .strict();

export const evaluationReportSchema = z
  .object({
    interviewSummary: z.string().min(1).max(4000),
    strengths: z.array(z.string().min(1).max(400)).min(1).max(8),
    improvementAreas: z.array(z.string().min(1).max(400)).min(1).max(8),
    units: z.array(unitEvaluationSchema).min(1).max(20),
  })
  .strict();

export type CriterionScore = z.infer<typeof criterionScoreSchema>;
export type UnitEvaluation = z.infer<typeof unitEvaluationSchema>;
export type EvaluationReport = z.infer<typeof evaluationReportSchema>;
