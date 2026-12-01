import { z } from "zod";
// Both fixes are retained: the privacy-safe LlmError envelope and the
// TT-8 boundary parser that turns malformed JSON into a 400, not a 500.
import { errorResponse, jsonError, llmErrorProviderResponse, parseJsonBody } from "@/lib/api/respond";
import { LlmError } from "@/lib/ai/llm";
import { requireApiAccount } from "@/lib/auth/guard";
import {
  agentConfigSchema,
  AgentError,
  AGENT_FIELDS,
  createInterviewFromAgentConfig,
  runAgentTurn,
} from "@/lib/interview/agent";

/**
 * POST /api/v1/interviews/agent — the AI Interview Agent's server boundary
 * (FR-SETUP-006/007). "turn" runs one conversational generation with the
 * candidate's configured LLM; "create" auto-creates the interview from the
 * generated configuration. Both operations run server-side — the browser
 * never sees an API key or chooses a provider/model (ADR-0005, ADR-006).
 */
const requestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("turn"),
    messages: z
      .array(
        z
          .object({ role: z.enum(["agent", "candidate"]), content: z.string().trim().min(1).max(5000) })
          .strict(),
      )
      .min(1)
      // Six-field planning needs the opening answer plus six answers.
      .max(13),
  }),
  z.object({
    action: z.literal("create"),
    config: agentConfigSchema,
    missingFields: z.array(z.enum(AGENT_FIELDS)),
    idempotencyKey: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._:-]{1,100}$/)
      .optional(),
  }),
]);

function mapAgentError(error: unknown): Response {
  if (error instanceof LlmError) {
    return llmErrorProviderResponse(error);
  }
  if (error instanceof AgentError) {
    const status =
      error.code === "invalid_input"
        ? 400
        : error.code === "category_unavailable"
          ? 409
          : 502;
    return jsonError(status, error.code, error.message);
  }
  // ProviderConfigError / InterviewError keep their established envelopes
  // (e.g. provider_route_missing → 409) via the shared mapper.
  return errorResponse(error);
}

export async function POST(request: Request): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  let body: z.infer<typeof requestSchema>;
  try {
    body = requestSchema.parse(await parseJsonBody(request));
  } catch {
    return jsonError(400, "invalid_input", "A valid agent action is required.");
  }

  try {
    if (body.action === "turn") {
      const result = await runAgentTurn(account.account.userId, { messages: body.messages });
      return Response.json({ result });
    }
    const session = await createInterviewFromAgentConfig(account.account.userId, {
      config: body.config,
      missingFields: body.missingFields,
      idempotencyKey: body.idempotencyKey,
    });
    return Response.json({ session }, { status: 201 });
  } catch (error) {
    return mapAgentError(error);
  }
}
