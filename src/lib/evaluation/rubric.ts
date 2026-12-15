/**
 * Approved evaluation rubric (Notion: Interview & Evaluation Design).
 *
 * Criteria are ordered and weighted per mode. Weights are integer basis points
 * so their sum is exact and the database can store them as NUMERIC(5,4)
 * without floating-point drift.
 */

export const RUBRIC_VERSION = "1.0.0";
export const PROMPT_VERSION = "evaluation-v1";

export const EVALUATION_CRITERIA = [
  {
    code: "relevance",
    label: "Relevance",
    definition:
      "How directly and completely the answer addresses the question that was asked.",
  },
  {
    code: "accuracy",
    label: "Accuracy and correctness",
    definition:
      "Factual and technical correctness, including whether claims are supported rather than invented.",
  },
  {
    code: "depth",
    label: "Depth and evidence",
    definition:
      "Concrete detail, examples, trade-offs and evidence that distinguish a real answer from a shallow one.",
  },
  {
    code: "structure",
    label: "Structure and reasoning",
    definition:
      "Logical organisation, clear reasoning and a coherent path from problem to conclusion.",
  },
  {
    code: "communication",
    label: "Communication and reflection",
    definition:
      "Clarity, concision and appropriate reflection on the candidate's own contribution and learning.",
  },
] as const;

export type CriterionCode = (typeof EVALUATION_CRITERIA)[number]["code"];
export type EvaluationMode = "supportive" | "balanced" | "rigorous";

export const MODE_WEIGHTS: Record<EvaluationMode, Record<CriterionCode, number>> = {
  supportive: {
    relevance: 2500,
    accuracy: 2000,
    depth: 1000,
    structure: 2000,
    communication: 2500,
  },
  balanced: {
    relevance: 2000,
    accuracy: 2500,
    depth: 2000,
    structure: 2000,
    communication: 1500,
  },
  rigorous: {
    relevance: 1500,
    accuracy: 3000,
    depth: 2000,
    structure: 2500,
    communication: 1000,
  },
};

/**
 * Anchors for the 0–5 scale. 0 is its own anchor rather than "the lowest end of
 * poor": it records that the candidate gave no assessable answer at all (for
 * example "I don't know"). Reserving 0 for that case keeps 1 meaning
 * "attempted but very poor", so a non-answer is never inflated into a real
 * attempt.
 */
export const SCORE_ANCHORS = [
  { score: 0, label: "No answer", meaning: "No assessable content: the candidate declined, said they did not know, or gave no relevant response." },
  { score: 1, label: "Very poor", meaning: "Fundamentally incorrect, irrelevant or no meaningful evidence." },
  { score: 2, label: "Weak", meaning: "Major gaps, limited support or unclear explanation." },
  { score: 3, label: "Adequate", meaning: "Partially meets expectations; some correct content but noticeable gaps." },
  { score: 4, label: "Strong", meaning: "Meets expectations with relevant detail and supporting evidence." },
  { score: 5, label: "Excellent", meaning: "Exceeds expectations with accurate, complete and well-supported reasoning." },
] as const;

export const CATEGORY_INDICATORS: Record<string, string[]> = {
  general: [
    "Relevance to the question.",
    "Completeness and directness.",
    "Clear structure.",
    "Communication and explanation.",
    "Appropriate examples and reflection.",
  ],
  technical: [
    "Technical correctness and conceptual understanding.",
    "Problem decomposition and solution approach.",
    "Implementation details, testing and validation.",
    "Trade-offs, constraints and performance/security considerations.",
    "Evidence that distinguishes personal contribution from team output.",
  ],
  behavioral: [
    "Situation and task clarity.",
    "The candidate's specific actions and personal contribution.",
    "Result and measurable or observable outcome.",
    "Reflection and lessons learned.",
    "Logical STAR structure without requiring rigid phrasing.",
  ],
};

export function weightsFor(mode: string): Record<CriterionCode, number> {
  return MODE_WEIGHTS[(mode as EvaluationMode) in MODE_WEIGHTS ? (mode as EvaluationMode) : "balanced"];
}

export function criterionLabel(code: string): string {
  return EVALUATION_CRITERIA.find((criterion) => criterion.code === code)?.label ?? code;
}

export function assertRubricWeights(): void {
  for (const mode of Object.keys(MODE_WEIGHTS) as EvaluationMode[]) {
    const total = Object.values(MODE_WEIGHTS[mode]).reduce((sum, value) => sum + value, 0);
    if (total !== 10_000) throw new Error(`Rubric weights for ${mode} must sum to 10000 basis points.`);
  }
}
