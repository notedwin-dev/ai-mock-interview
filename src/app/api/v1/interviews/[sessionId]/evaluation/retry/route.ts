import { after } from "next/server";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import { EvaluationError, retryEvaluation, runEvaluation } from "@/lib/evaluation/service";

/** POST /api/v1/interviews/[sessionId]/evaluation/retry — bounded manual retry. */
export async function POST(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/evaluation/retry">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { sessionId } = await ctx.params;
    await retryEvaluation(account.account.userId, sessionId);
    after(() => runEvaluation(sessionId));
    return Response.json({ queued: true });
  } catch (error) {
    if (error instanceof EvaluationError) {
      return jsonError(error.code === "not_found" ? 404 : 409, error.code, error.message);
    }
    return errorResponse(error);
  }
}
