import { z } from "zod";
import { errorResponse, jsonError, parseJsonBody } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import { completeComposedGeneration, GenerationError } from "@/lib/interview/generation";

/**
 * POST .../composed-generation/[id]/complete — the owner commits the LLM's
 * validated configuration to the generation record. Completion is idempotent:
 * a retry returns the same interview instead of creating a second one.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/complete">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const { id } = await ctx.params;
  try {
    const body = await parseJsonBody(request);
    return Response.json(
      await completeComposedGeneration(account.account.userId, id, body),
    );
  } catch (error) {
    if (error instanceof GenerationError) {
      const status =
        error.code === "not_found"
          ? 404
          : error.code === "invalid_input"
            ? 400
            : 409;
      return jsonError(status, error.code, error.message);
    }
    if (error instanceof z.ZodError) {
      return jsonError(400, "invalid_input", "Invalid generated configuration.");
    }
    return errorResponse(error);
  }
}
