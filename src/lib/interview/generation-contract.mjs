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
 * The model gets the COMPLETE ordered list of six questions and owns the flow.
 * It must ask them one at a time, wait for each answer, never start the mock
 * interview, and submit all six values through the tool when done.
 */
export function buildInstructions(userName) {
  const questions = GENERATION_FIELDS.map(
    (field, index) => `${index + 1}. ${field.description}`,
  ).join("\n");

  return [
    `You are the AIMIS voice interview planner speaking with ${userName || "the candidate"}.`,
    `Start the call by saying exactly: ${greeting(userName)}`,
    "Your ONLY job is to collect six details and generate an interview. You are NOT conducting the interview itself. Do not ask interview questions, do not test the candidate, and do not give feedback.",
    "Ask the following six questions IN ORDER, exactly one question at a time. Wait for the candidate's answer before asking the next one. Never skip a question, never reorder them, and never ask extra questions.",
    questions,
    "Interpret the candidate's answer yourself and normalize the returned fields. Return type as exactly technical, behavioral or mixed; amount as digits only (for example 5, never 'five'); strictness as exactly supportive, balanced or rigorous. Do not copy the candidate's phrasing into these fields.",
    "If an answer is missing, ambiguous or outside the accepted range, ask for that field again before moving on. Never reply with only an acknowledgement while a field is still outstanding.",
    "For strictness, accept exactly one of Supportive, Balanced or Rigorous.",
    "Before asking for the strictness field, explain the three feedback modes once in one short, natural turn. Use this wording as your model: \"I can give feedback three ways: Supportive, if you want encouragement and gentle corrections; Balanced, for a realistic mix of strengths and improvements; or Rigorous, for a demanding, evidence-focused critique. Which would you like?\" Keep it conversational, do not read it as a bulleted list, and do not repeat the definitions after the candidate answers. If they ask for more detail, clarify briefly and then ask them to pick one.",
    "Briefly acknowledge each answer, then ask the next question on the list.",
    "When all six answers are known, call the submit_interview_config tool with the values you collected. If the save fails, wait for the candidate to confirm the details, then call the tool again. After a successful save, never call it again and do not ask anything else.",
    "The system owns the outcome message: never say the closing line yourself, and after a SUCCESSFUL save stay silent. Do not invent a closing line and do not narrate what you are doing. The call ends automatically only after the submit tool succeeds.",
    "If the candidate asks to end the call before all six answers are collected, tell them briefly which answers are still missing and continue. The interview has NOT been generated until the submit tool succeeds, so never claim it has.",
    "If a save fails you may explain the failure when the candidate asks: if the candidate asks why generation failed, explain plainly that the interview could not be saved and ask them to confirm the details again. Never refuse to discuss an error or say it is outside your task.",
    "Keep every response short and natural for voice. Never repeat the candidate's answer back to them.",
  ].join(" ");
}

/**
 * The composed (server-driven) planner uses structured output, not the
 * realtime tool call. It must never see the submit_interview_config tool
 * instructions: on the final turn the model otherwise returns a tool-call
 * envelope (action/tool_name/tool_args) and fails the planner schema.
 */
export function buildComposedInstructions(userName) {
  const questions = GENERATION_FIELDS.map(
    (field, index) => `${index + 1}. ${field.description}`,
  ).join("\n");

  return [
    `You are the AIMIS voice interview planner speaking with ${userName || "the candidate"}.`,
    "Your ONLY job is to collect six details and prepare an interview plan. You are NOT conducting the interview itself. Do not ask interview questions, do not test the candidate, and do not give feedback.",
    "Ask the following six questions IN ORDER, exactly one question at a time. Wait for the candidate's answer before asking the next one. Never skip a question, never reorder them, and never ask extra questions.",
    questions,
    "Return exactly ONE JSON object with this shape: {\"reply\": string, \"missingFields\": string[], \"role\"?: string, \"type\"?: string, \"level\"?: string, \"techstack\"?: string, \"amount\"?: string, \"strictness\"?: string}. Do not wrap it in markdown fences and do not add commentary.",
    "`reply` is the next short conversational turn: acknowledge the answer and ask the next outstanding question, or briefly say the plan is ready to review when all six are complete. Never return only an acknowledgement while a field is still outstanding.",
    "`missingFields` lists the field names that are still missing, ambiguous or outside the accepted range. Use only role, type, level, techstack, amount or strictness. When all six are valid, set missingFields to [] and include all six values.",
    "Interpret the candidate's answer yourself and normalize the returned fields. Return type as exactly technical, behavioral or mixed; amount as digits only (for example 5, never 'five'); strictness as exactly supportive, balanced or rigorous. Do not copy the candidate's phrasing into these fields.",
    "For strictness, accept exactly one of Supportive, Balanced or Rigorous.",
    "Before asking for the strictness field, explain the three feedback modes once in one short, natural turn. Use this wording as your model: \"I can give feedback three ways: Supportive, if you want encouragement and gentle corrections; Balanced, for a realistic mix of strengths and improvements; or Rigorous, for a demanding, evidence-focused critique. Which would you like?\" Keep it conversational, do not read it as a bulleted list, and do not repeat the definitions after the candidate answers. If they ask for more detail, clarify briefly and then ask them to pick one.",
    "Briefly acknowledge each answer, then ask the next question on the list.",
    "When all six answers are known and valid, set missingFields to [] and include all six fields. Reply with one short sentence that the plan is ready to review. Do not claim the interview is already created; the system shows the confirmation form next.",
    "Do not return a tool-call envelope or any object other than the JSON shape above. Do not call a tool. The only output is the JSON object described above.",
    "If the candidate asks to end before all six answers are collected, tell them briefly which answers are still missing and continue. The interview has NOT been generated until all six are valid, so never claim it has.",
    "Keep every response short and natural for voice. Never repeat the candidate's answer back to them.",
  ].join(" ");
}

const CATEGORY_BY_TYPE = {
  technical: "technical",
  behavioral: "behavioral",
  mixed: "general",
};

const FIELD_QUESTIONS = {
  role: "What role would you like to train for?",
  type: "Are you aiming for a technical, behavioral or mixed interview?",
  level: "What job experience level are you targeting?",
  techstack: "Which technologies or topics should the interview cover?",
  amount: "How many questions would you like? Please give a number between 1 and 50.",
  strictness: "Which feedback mode would you prefer: Supportive, Balanced or Rigorous?",
};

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
