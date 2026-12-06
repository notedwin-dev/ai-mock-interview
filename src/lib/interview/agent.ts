import { generateStructured, type LlmRoute, type StructuredOptions } from "@/lib/ai/llm";
import { db } from "@/lib/db";
import {
  getActiveRuntimeMode,
  listProviderConfigurations,
  resolveForOutboundCall,
} from "@/lib/providers/config";
import {
  buildComposedInstructions,
  mapAnswersToConfig,
  questionForField,
} from "@/lib/interview/generation-contract.mjs";
import { candidateDisplayName } from "@/lib/interview/candidate-name";
import { z } from "zod";
// Both sides combined: creation idempotency replay from our review fixes plus
// the generation fields/created-interview shape from the runtime batch.
import {
  createInterviewSession,
  findExistingInterviewCreation,
  type CreatedInterview,
} from "./service";
import type { InterviewSetupInput } from "./validation";
import { selectRuntime } from "./runtime";

/**
 * Planner turn service (FR-SETUP-006; backlog slice 25). It gathers the six
 * approved planning fields conversationally, using the SAME prompt as the
 * Gemini Live planner, then maps the answers onto a structured configuration
 * that the UI shows BEFORE auto-creating the interview. No manual setup form
 * sits between generation and creation.
 *
 * The agent is a pure turn service: it never writes to the database. Session
 * creation stays in the existing interview service so its provider-route
 * snapshot and fail-closed rules remain the single source of truth.
 */

/** The six fields of the shared Gemini Live planner contract. */
export const AGENT_FIELDS = ["role", "type", "level", "techstack", "amount", "strictness"] as const;
export type AgentField = (typeof AGENT_FIELDS)[number];
export const AGENT_CATEGORIES = ["general", "technical", "behavioral"] as const;
export const AGENT_STRICTNESS = ["supportive", "balanced", "rigorous"] as const;

/** Supported question budget, shared by the config schema and answer validation. */
export const MIN_QUESTION_COUNT = 1;
export const MAX_QUESTION_COUNT = 50;

export const agentConfigSchema = z
  .object({
    purpose: z.string().trim().min(1).max(500),
    jobRole: z.string().trim().min(1).max(150),
    jobDescription: z.string().trim().max(8000).default(""),
    experienceLevel: z.string().trim().max(120).optional(),
    techStack: z.array(z.string().trim().min(1).max(80)).max(40).optional(),
    questionCount: z
      .number()
      .int()
      .min(MIN_QUESTION_COUNT)
      .max(MAX_QUESTION_COUNT)
      .optional(),
    strictness: z.enum(AGENT_STRICTNESS),
    category: z.enum(AGENT_CATEGORIES),
  })
  .strict();
export type AgentConfig = z.infer<typeof agentConfigSchema>;

/**
 * The model returns a conversational reply, the fields it still needs and the
 * six answers gathered so far. A config is NEVER accepted from the model: it
 * is derived from complete answers through the shared `mapAnswersToConfig`.
 */
export const agentLlmOutputSchema = z
  .object({
    reply: z.string().trim().min(1).max(2000),
    missingFields: z.array(z.enum(AGENT_FIELDS)),
    role: z.string().trim().max(150).optional(),
    type: z.string().trim().max(40).optional(),
    level: z.string().trim().max(120).optional(),
    techstack: z.string().trim().max(500).optional(),
    amount: z.string().trim().max(20).optional(),
    strictness: z.string().trim().max(40).optional(),
  })
  .strict();
export type AgentLlmOutput = z.infer<typeof agentLlmOutputSchema>;

/** Empty answers count as missing even if the model omits them from its list. */
function collectedAnswers(output: AgentLlmOutput): Record<AgentField, string> {
  return {
    role: output.role ?? "",
    type: output.type ?? "",
    level: output.level ?? "",
    techstack: output.techstack ?? "",
    amount: output.amount ?? "",
    strictness: output.strictness ?? "",
  };
}

/**
 * The composed planner's closing turn. Kept identical to the sentence in
 * `buildComposedInstructions` (generation-contract.mjs) and asserted by a test;
 * the realtime worker's closing line is only spoken after the save, so this
 * line says "ready to review" instead of claiming the interview exists.
 */
export const COMPOSED_READY_REPLY =
  "Your interview plan is ready to review. Thank you for the call.";

/** Correction used when the model claims a save that did not happen. */
export const COMPOSED_NOT_READY_REPLY = "I have not created the interview yet.";

/** The three fields with a canonical vocabulary; free text stays as spoken. */
const CANONICAL_FIELDS: readonly AgentField[] = ["type", "amount", "strictness"];

function answerWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Canonical interview type. The candidate may say "mix", "general" or
 * "technical and behavioral"; all of those are the same approved value. A
 * value with no single recognised meaning stays empty so the field is re-asked
 * instead of guessed.
 */
function canonicalType(value: string): string {
  const tokens = answerWords(value);
  const has = (words: readonly string[]) => tokens.some((token) => words.includes(token));
  const technical = has(["technical", "tech"]);
  const behavioral = has(["behavioral", "behavioural", "behavior", "behaviour"]);
  // "Technical and behavioral" is the approved mixed interview, not one of the
  // two halves.
  if (technical && behavioral) return "mixed";
  if (has(["mixed", "mix", "general"])) return "mixed";
  if (technical) return "technical";
  if (behavioral) return "behavioral";
  return "";
}

const STRICTNESS_SYNONYMS: Record<"supportive" | "balanced" | "rigorous", readonly string[]> = {
  supportive: ["supportive", "support", "gentle", "encouraging", "encouragement"],
  balanced: ["balanced", "balance", "moderate", "realistic", "fair"],
  rigorous: ["rigorous", "rigor", "strict", "demanding", "tough"],
};

/**
 * Canonical feedback mode. "Still supportive" is supportive; "not strict" is
 * ambiguous, because a negated mode is not the opposite mode. Anything that
 * names two modes or carries a negation is left empty and therefore re-asked.
 */
function canonicalStrictness(value: string): string {
  const tokens = answerWords(value);
  if (tokens.some((token) => ["not", "no", "never", "neither", "nor"].includes(token))) return "";
  const matches = (Object.keys(STRICTNESS_SYNONYMS) as (keyof typeof STRICTNESS_SYNONYMS)[]).filter(
    (mode) => tokens.some((token) => STRICTNESS_SYNONYMS[mode].includes(token)),
  );
  return matches.length === 1 ? matches[0] : "";
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
};

/**
 * Canonical question budget as digits. Exactly one number expression is
 * accepted ("10", "10 questions", "ten", "twenty five"). A range or a choice
 * ("between 5 and 10", "five or six") is ambiguous and stays empty so the
 * amount is re-asked instead of being narrowed to a number the candidate did
 * not choose.
 */
function canonicalAmount(value: string): string {
  const text = value.trim().toLowerCase();
  const digitGroups = text.match(/\d+/g);
  if (digitGroups) return digitGroups.length === 1 ? String(Number.parseInt(digitGroups[0], 10)) : "";
  const tokens = text.replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  const values = tokens
    .filter((token) => NUMBER_WORDS[token] !== undefined)
    .map((token) => NUMBER_WORDS[token]);
  if (values.length === 1) return String(values[0]);
  // "twenty five" / "forty two" is one number: a tens word followed by a unit.
  if (values.length === 2 && values[0] >= 20 && values[0] % 10 === 0 && values[1] >= 1 && values[1] <= 9) {
    return String(values[0] + values[1]);
  }
  return "";
}

const COMPLETION_CLAIM =
  /\b(?:submitted|submitting|generated|created|saved|all set|ready to review|finished)\b/i;
const COMPLETION_NEGATION =
  /\b(?:not|never|no|cannot|failed|couldn['t]*|didn['t]*|isn['t]*|wasn['t]*|haven['t]*)\b/i;

/** True when the model says it already saved the plan. */
function claimsCompletion(reply: string): boolean {
  return COMPLETION_CLAIM.test(reply) && !COMPLETION_NEGATION.test(reply);
}

export const agentTurnInputSchema = z
  .object({
    messages: z
      .array(
        z
          .object({
            role: z.enum(["agent", "candidate"]),
            content: z.string().trim().min(1).max(5000),
          })
          .strict(),
      )
      // An empty conversation is the server-initiated opening turn: the
      // interviewer speaks first, exactly like the realtime path, so the
      // candidate never appears to have said something they did not.
      .max(60),
  })
  .strict();
export type AgentTurnInput = z.infer<typeof agentTurnInputSchema>;

export type AgentErrorCode =
  | "invalid_input"
  | "turn_limit"
  | "generation_failed"
  | "category_unavailable";

export class AgentError extends Error {
  readonly code: AgentErrorCode;

  constructor(code: AgentErrorCode, message: string) {
    super(message);
    this.name = "AgentError";
    this.code = code;
  }
}

export interface AgentResult {
  reply: string;
  missingFields: AgentLlmOutput["missingFields"];
  config: AgentConfig | null;
  ready: boolean;
}

export interface AgentDeps {
  resolveRoute?: (userId: string) => Promise<LlmRoute>;
  /** Same greeting name the realtime planner receives in dispatch metadata. */
  resolveUserName?: (userId: string) => Promise<string>;
  generate?: (
    route: LlmRoute,
    options: StructuredOptions<AgentLlmOutput>,
  ) => Promise<AgentLlmOutput>;
}

async function defaultResolveRoute(userId: string): Promise<LlmRoute> {
  const resolved = await resolveForOutboundCall(userId, "llm");
  return {
    providerName: resolved.providerName,
    providerType: resolved.providerType,
    baseUrl: resolved.baseUrl,
    modelId: resolved.modelId,
    apiKey: resolved.apiKey,
  };
}

export async function runAgentTurn(
  userId: string,
  input: unknown,
  deps: AgentDeps = {},
): Promise<AgentResult> {
  let parsed: AgentTurnInput;
  try {
    parsed = agentTurnInputSchema.parse(input);
  } catch (error) {
    throw new AgentError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid agent conversation.",
    );
  }

  // Use the same display name and opening greeting as the realtime planner.
  const userName = await (deps.resolveUserName ?? candidateDisplayName)(userId);
  const options: StructuredOptions<AgentLlmOutput> = {
    schema: agentLlmOutputSchema,
    // The composed planner returns structured JSON, not the realtime worker's
    // submit_interview_config tool call. The shared conversational base keeps
    // the greeting, question order and strictness wording identical.
    // The opening turn has no candidate message at all, so the interviewer
    // speaks first. A single message is still treated as an opening for older
    // clients and for a candidate who answers before the greeting is shown.
    instructions: buildComposedInstructions(userName, {
      opening: parsed.messages.length <= 1,
    }),
    prompt:
      parsed.messages.length === 0
        ? "Begin the call now."
        : parsed.messages
            .map((message) => `${message.role}: ${message.content}`)
            .join("\n"),
  };
  const route = await (deps.resolveRoute ?? defaultResolveRoute)(userId);
  const generate = deps.generate ?? generateStructured;
  const output = agentLlmOutputSchema.parse(await generate(route, options));

  // Canonicalise the three closed-vocabulary fields before deciding what is
  // still missing. "mix", "ten" and "still supportive" are answers, not
  // reasons to ask the candidate again; the spoken answers stay untouched.
  const answers: Record<AgentField, string> = {
    ...collectedAnswers(output),
    type: canonicalType(output.type ?? ""),
    amount: canonicalAmount(output.amount ?? ""),
    strictness: canonicalStrictness(output.strictness ?? ""),
  };
  // `mapAnswersToConfig` silently drops 0 / non-numeric amounts, and a value
  // above the schema maximum fails with no field named in the result. Either
  // case must keep the plan unready and ask for the amount again.
  const questionCount = /^\d{1,2}$/.test(answers.amount)
    ? Number.parseInt(answers.amount, 10)
    : Number.NaN;
  const amountValid =
    Number.isInteger(questionCount) &&
    questionCount >= MIN_QUESTION_COUNT &&
    questionCount <= MAX_QUESTION_COUNT;
  const missingFields = [
    ...new Set<AgentField>([
      // A recognised canonical value wins over a stale missing entry. The
      // model sometimes lists a field it has already normalised (for example
      // it returns "supportive" and still names strictness as missing), which
      // used to make the candidate answer the same question twice. Free-text
      // fields keep the model's ambiguity signal because only the model can
      // judge whether an answer actually addresses them.
      ...output.missingFields.filter(
        (field) => !CANONICAL_FIELDS.includes(field) || answers[field].length === 0,
      ),
      ...AGENT_FIELDS.filter(
        (field) => answers[field].length === 0 || (field === "amount" && !amountValid),
      ),
    ]),
  ];
  const mapped = missingFields.length === 0
    ? agentConfigSchema.safeParse(mapAnswersToConfig(answers))
    : null;
  const config = mapped?.success ? mapped.data : null;
  // The model said the plan was ready but no valid configuration came out of
  // it. Ending silently here would leave the candidate on a dead screen with
  // an unsaved interview, so fail loudly with the retryable route message.
  if (missingFields.length === 0 && config === null) {
    throw new AgentError(
      "generation_failed",
      "The interview could not be created from those details, so nothing was saved. Please try again.",
    );
  }
  // Closing intent must not depend on the model's phrasing: when the plan is
  // ready the candidate hears the shared deterministic sentence, never a
  // question or a claim that something was saved. A false completion claim
  // while fields are still outstanding is corrected before the repair question.
  let reply = config ? COMPOSED_READY_REPLY : output.reply.trim();
  if (!config && claimsCompletion(reply)) reply = COMPOSED_NOT_READY_REPLY;
  if (!reply) reply = COMPOSED_NOT_READY_REPLY;
  // A model may acknowledge an answer without asking for the field that is
  // still missing (the classic "Got it!" dead end). Append a deterministic
  // question for the first outstanding field unless the reply already asks one.
  // Take that field from AGENT_FIELDS, not the model-ordered array, so the six
  // questions stay in the shared required order.
  const firstOutstanding = AGENT_FIELDS.find((field) => missingFields.includes(field));
  const needsQuestion = firstOutstanding !== undefined && !reply.includes("?");
  return {
    reply: needsQuestion ? `${reply} ${questionForField(firstOutstanding)}` : reply,
    missingFields,
    config,
    ready: config !== null,
  };
}

export const agentCreationInputSchema = z
  .object({
    config: agentConfigSchema,
    missingFields: z.array(z.enum(AGENT_FIELDS)),
    idempotencyKey: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._:-]{1,100}$/)
      .optional(),
  })
  .strict();

export interface AgentCreationDeps {
  findCategory?: (code: string) => Promise<{ categoryId: string } | null>;
  findExisting?: (
    userId: string,
    idempotencyKey: string,
  ) => Promise<CreatedInterview | null>;
  createSession?: (
    userId: string,
    input: InterviewSetupInput,
    idempotencyKey?: string,
  ) => Promise<CreatedInterview>;
}

/**
 * Auto-creates the interview from the generated configuration (FR-SETUP-006,
 * FR-SETUP-007, FR-INTERVIEW-001). There is no manual form in between: the
 * validated config maps straight onto the existing session creation service,
 * which snapshots the LLM route and fails closed when no valid provider is
 * configured. A config with outstanding fields is refused before any write.
 */
export async function createInterviewFromAgentConfig(
  userId: string,
  input: unknown,
  deps: AgentCreationDeps = {},
): Promise<CreatedInterview> {
  let parsed: z.infer<typeof agentCreationInputSchema>;
  try {
    parsed = agentCreationInputSchema.parse(input);
  } catch (error) {
    throw new AgentError(
      "invalid_input",
      error instanceof Error ? error.message : "Invalid generated configuration.",
    );
  }
  if (parsed.missingFields.length > 0) {
    throw new AgentError(
      "invalid_input",
      "Complete every interview detail before creating the session.",
    );
  }

  const idempotencyKey = parsed.idempotencyKey?.trim() || undefined;
  // A retry must replay the original session even if its category has since
  // been deactivated: only requests that would create a NEW session need the
  // active-category check.
  if (idempotencyKey) {
    const findExisting = deps.findExisting ?? findExistingInterviewCreation;
    const existing = await findExisting(userId, idempotencyKey);
    if (existing) return existing;
  }

  const findCategory =
    deps.findCategory ??
    (async (code: string) =>
      db.interviewCategory.findFirst({
        where: { categoryCode: code, isActive: true },
        select: { categoryId: true },
      }));
  const category = await findCategory(parsed.config.category);
  if (!category) {
    throw new AgentError(
      "category_unavailable",
      "The selected interview category is not available.",
    );
  }

  const createSession = deps.createSession ?? createInterviewSession;
  // Strictness maps 1:1 to the approved evaluation mode vocabulary. The
  // runtime is the account's ACTIVE mode, resolved exactly like the planner UI
  // (`selectRuntime` handles a legacy null column): the planner must never
  // force the composed pipeline on a realtime account. The interview itself is
  // independent of how it was planned.
  const runtime = selectRuntime(
    await listProviderConfigurations(userId),
    await getActiveRuntimeMode(userId),
  );
  return createSession(userId, {
    jobRole: parsed.config.jobRole,
    jobDescription: parsed.config.jobDescription || undefined,
    experienceLevel: parsed.config.experienceLevel,
    techStack: parsed.config.techStack,
    questionCount: parsed.config.questionCount,
    categoryId: category.categoryId,
    evaluationMode: parsed.config.strictness,
    // Only an actual realtime selection maps to the native agent. A custom
    // account whose rows are incomplete resolves to "none", and must keep its
    // custom choice instead of being silently converted into preset_realtime.
    runtimeMode: runtime.mode === "realtime" ? "preset_realtime" : "custom",
  }, idempotencyKey);
}
