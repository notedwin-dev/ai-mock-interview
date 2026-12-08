/**
 * Shared contract for the voice interview-planning workflow.
 *
 * Kept as plain ESM so the Next.js server code and the standalone LiveKit
 * worker import the SAME field definitions, prompt and mapping. The realtime
 * model owns the conversation; this module only defines WHAT to collect and
 * the exact prompt/tool contract it uses to do so.
 */

import { CAPTION_TOPIC } from "../utils/constants.mjs";

/**
 * LiveKit room data topic for instant captions during generation.
 * Re-exported from the shared constants module (all shared constants live in
 * `lib/utils/constants.*`); this module keeps exporting
 * it so existing consumers — including the standalone agent — are unchanged.
 */
export { CAPTION_TOPIC };

export const GENERATION_FIELDS = [
  { name: "role", description: "What role would you like to train for?", required: true },
  {
    name: "type",
    description: "Are you aiming for a technical, behavioral or mixed interview?",
    required: true,
  },
  { name: "level", description: "What job experience level are you targeting?", required: true },
  {
    name: "techstack",
    description: "Which technologies or topics should the interview cover?",
    required: true,
  },
  {
    name: "amount",
    description: "How many questions would you like me to prepare for you?",
    required: true,
  },
  {
    name: "strictness",
    description: "How strict should the feedback be: Supportive, Balanced or Rigorous?",
    required: true,
  },
];

/** JSON schema for the realtime model's submit tool — generated from the fields. */
export const TOOL_PARAMETERS = {
  type: "object",
  properties: Object.fromEntries(
    GENERATION_FIELDS.map((field) => [field.name, { type: "string", description: field.description }]),
  ),
  required: GENERATION_FIELDS.map((field) => field.name),
  additionalProperties: false,
};

export function greeting(userName) {
  const name = typeof userName === "string" && userName.trim() ? userName.trim() : "there";
  return `Hello, ${name}! Let's prepare your interview. I'll ask you a few questions and generate a perfect interview just for you. Are you ready?`;
}

export function closingLine() {
  return "Your interview has been generated. Thank you for the call.";
}

/**
 * Conversation rules shared by both planner pipelines: the realtime worker
 * with its submit tool and the composed JSON planner. Only the output
 * mechanism differs, never the greeting, question order or behaviour.
 */
function plannerBaseInstructions(userName, { includeGreeting = true } = {}) {
  const questions = GENERATION_FIELDS.map(
    (field, index) => `${index + 1}. ${field.description}`,
  ).join("\n");

  return [
    `You are the AIMIS voice interview planner speaking with ${userName || "the candidate"}.`,
    ...(includeGreeting ? [`Start the call by saying exactly: ${greeting(userName)}`] : []),
    "Your ONLY job is to collect six details and prepare an interview plan. You are NOT conducting the interview itself. Do not ask interview questions, do not test the candidate, and do not give feedback.",
    "Ask the following six questions IN ORDER, exactly one question at a time. Wait for the candidate's answer before asking the next one. Never skip a question, never reorder them, and never ask extra questions.",
    questions,
    "Interpret the candidate's answer yourself and normalize the returned fields. Return type as exactly technical, behavioral or mixed; amount as digits only (for example 5, never 'five'); strictness as exactly supportive, balanced or rigorous. Do not copy the candidate's phrasing into these fields.",
    "If an answer is missing, ambiguous or outside the accepted range, ask for that field again before moving on. Never reply with only an acknowledgement while a field is still outstanding.",
    "For strictness, accept exactly one of Supportive, Balanced or Rigorous.",
    "Before asking for the strictness field, explain the three feedback modes once in one short, natural turn. Use this wording as your model: \"I can give feedback three ways: Supportive, if you want encouragement and gentle corrections; Balanced, for a realistic mix of strengths and improvements; or Rigorous, for a demanding, evidence-focused critique. Which would you like?\" Keep it conversational, do not read it as a bulleted list, and do not repeat the definitions after the candidate answers. If they ask for more detail, clarify briefly and then ask them to pick one.",
    "Briefly acknowledge each answer, then ask the next question on the list.",
    "If the candidate asks to end the call before all six answers are collected, tell them briefly which answers are still missing and continue. The interview has NOT been generated until all six answers are valid, so never claim it has.",
    "Keep every response short and natural for voice. Never repeat the candidate's answer back to them.",
  ];
}

/**
 * Realtime planner: the Gemini Live worker owns the tool call. The greeting,
 * questions and conversational rules come from the shared base above.
 */
export function buildInstructions(userName) {
  return [
    ...plannerBaseInstructions(userName),
    "When all six answers are known, call the submit_interview_config tool with the values you collected. If the save fails, wait for the candidate to confirm the details, then call the tool again. After a successful save, never call it again and do not ask anything else.",
    "The system owns the outcome message: never say the closing line yourself, and after a SUCCESSFUL save stay silent. Do not invent a closing line and do not narrate what you are doing. The call ends automatically only after the submit tool succeeds.",
    "If a save fails you may explain the failure when the candidate asks: if the candidate asks why generation failed, explain plainly that the interview could not be saved and ask them to confirm the details again. Never refuse to discuss an error or say it is outside your task.",
  ].join(" ");
}

/**
 * The composed planner's final conversational turn. `agent.ts` repeats this
 * exact sentence as COMPOSED_READY_REPLY and a test keeps the two in sync.
 * The realtime planner's closing line is spoken by the worker only AFTER the
 * save succeeds, so this line stays truthful until the client saves the plan.
 */
const COMPOSED_READY_LINE =
  "Your interview plan is ready to review. Thank you for the call.";

/**
 * Composed planner: identical conversation to the realtime planner, but the
 * output is structured JSON instead of a tool call. The opening turn must use
 * the exact same greeting as the realtime worker.
 */
export function buildComposedInstructions(userName, options = {}) {
  return [
    ...plannerBaseInstructions(userName, { includeGreeting: options.opening === true }),
    options.opening
      ? "This is the first turn. Begin your reply with the exact greeting above, then ask the first question. If the candidate's opening message already contains answers, such as the role, interview type, level, topics, question count or feedback mode, record every answer it contains and ask only for the fields that are still missing; never ask again for a detail they already gave."
      : "",
    "Return exactly ONE JSON object with this shape: {\"reply\": string, \"missingFields\": string[], \"role\"?: string, \"type\"?: string, \"level\"?: string, \"techstack\"?: string, \"amount\"?: string, \"strictness\"?: string}. Do not wrap it in markdown fences and do not add commentary.",
    "`reply` is the next short conversational turn: acknowledge the answer and ask the next outstanding question. Never return only an acknowledgement while a field is still outstanding.",
    "`missingFields` lists the field names that are still missing, ambiguous or outside the accepted range. Use only role, type, level, techstack, amount or strictness.",
    "On every turn, include every answer the candidate has given so far, not only the newest one. One sentence may answer several fields, such as the role, level, topics and question count together; record all of them and never ask again for a detail that is already answered.",
    `When all six answers are known and valid, set missingFields to [] and include all six fields. Reply with exactly: "${COMPOSED_READY_LINE}" Do not claim the interview is already created and do not ask anything else; the system saves the plan and shows the confirmation form next.`,
    "Do not return a tool-call envelope or any object other than the JSON shape above. Do not call a tool. The only output is the JSON object described above.",
  ].filter(Boolean).join(" ");
}

const CATEGORY_BY_TYPE = {
  technical: "technical",
  behavioral: "behavioral",
  mixed: "general",
};

/**
 * Repair questions used when the model only acknowledges an answer. They are
 * derived from the shared field descriptions so the composed planner asks the
 * candidate exactly what the realtime planner asks, never a paraphrase.
 */
const FIELD_QUESTIONS = Object.fromEntries(
  GENERATION_FIELDS.map((field) => [field.name, field.description]),
);

export function questionForField(field) {
  return FIELD_QUESTIONS[field] ?? "Could you clarify that answer?";
}

/** Turns the six submitted answers into the existing approved agent config. */
export function mapAnswersToConfig(answers) {
  const role = String(answers.role ?? "").trim();
  const type = String(answers.type ?? "").trim().toLowerCase();
  const level = String(answers.level ?? "").trim();
  const techstack = String(answers.techstack ?? "").trim();
  const amount = String(answers.amount ?? "").trim();
  const requestedStrictness = String(answers.strictness ?? "").trim().toLowerCase();
  const strictness = ["supportive", "balanced", "rigorous"].includes(requestedStrictness)
    ? requestedStrictness
    : "balanced";
  const count = Number.parseInt(amount, 10);
  return {
    purpose: `Prepare a ${type || "mixed"} interview for ${role}.`,
    jobRole: role,
    jobDescription: "",
    experienceLevel: level,
    techStack: techstack.split(/[,\n]+/).map((part) => part.trim()).filter(Boolean),
    questionCount: Number.isFinite(count) && count > 0 ? count : undefined,
    strictness,
    category: CATEGORY_BY_TYPE[type] ?? "general",
  };
}
