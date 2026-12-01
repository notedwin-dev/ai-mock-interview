import { errorResponse, jsonError, llmErrorProviderResponse, parseJsonBody } from "@/lib/api/respond";
import { LlmError } from "@/lib/ai/llm";
import { requireApiAccount } from "@/lib/auth/guard";
import { AgentError, agentTurnInputSchema, runAgentTurn } from "@/lib/interview/agent";
import { assertComposedOwner, GenerationError } from "@/lib/interview/generation";

/**
 * POST .../composed-generation/[id]/turn — one planner turn through the
 * caller's configured LLM (custom mode). The generation id is the capability:
 * ownership is checked at the server boundary before any provider call.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/turn">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;
  try {
    await assertComposedOwner(userId, id);
    const body = agentTurnInputSchema.parse(await parseJsonBody(request));
    const result = await runAgentTurn(userId, body);
    return Response.json({ result });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    if (error instanceof LlmError) return llmErrorProviderResponse(error);
    if (error instanceof AgentError) {
      const status =
        error.code === "invalid_input" ? 400 : error.code === "category_unavailable" ? 409 : 502;
      return jsonError(status, error.code, error.message);
    }
    // ProviderConfigError and malformed bodies keep their established envelopes.
    return errorResponse(error);
  }
}
