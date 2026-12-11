import { EVALUATION_CRITERIA, weightsFor, type CriterionCode } from "./rubric";
import type { CriterionScore, UnitEvaluation } from "./schema";

/** Round half-up to two decimals (the DB stores NUMERIC(3,2)). */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function scoreMap(criteria: CriterionScore[]): Map<CriterionCode, number> {
  return new Map(criteria.map((criterion) => [criterion.criterionCode, criterion.score]));
}

/**
 * Weighted score for one unit. The model supplies criterion scores; the
 * weighted total is always computed here, never trusted from the model.
 * The floor is 0: an unanswered question scores 0, and clamping it to 1 would
 * misreport a genuinely empty answer as a poor-but-present one.
 */
export function weightedScore(criteria: CriterionScore[], mode: string): number {
  const scores = scoreMap(criteria);
  const weights = weightsFor(mode);
  let total = 0;
  for (const criterion of EVALUATION_CRITERIA) {
    const score = scores.get(criterion.code);
    if (score === undefined) {
      throw new Error(`Missing criterion score: ${criterion.code}`);
    }
    total += score * (weights[criterion.code] / 10_000);
  }
  return round2(Math.min(5, Math.max(0, total)));
}

/**
 * Overall score: average each criterion across all assessed units, then apply
 * the mode weights. This keeps every unit's evidence visible instead of
 * letting one long answer dominate the arithmetic. A candidate who could not
 * answer anything scores 0, which is an honest result rather than an error.
 */
export function overallScore(units: UnitEvaluation[], mode: string): number {
  const weights = weightsFor(mode);
  const totals = new Map<CriterionCode, { sum: number; count: number }>();
  for (const unit of units) {
    for (const criterion of unit.criteria) {
      const current = totals.get(criterion.criterionCode) ?? { sum: 0, count: 0 };
      current.sum += criterion.score;
      current.count += 1;
      totals.set(criterion.criterionCode, current);
    }
  }
  let total = 0;
  for (const criterion of EVALUATION_CRITERIA) {
    const entry = totals.get(criterion.code);
    if (!entry || entry.count === 0) throw new Error(`No score for criterion: ${criterion.code}`);
    total += (entry.sum / entry.count) * (weights[criterion.code] / 10_000);
  }
  return round2(Math.min(5, Math.max(0, total)));
}
