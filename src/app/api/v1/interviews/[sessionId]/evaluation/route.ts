import { after } from "next/server";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import {
  EvaluationError,
  getEvaluationState,
  runEvaluation,
} from "@/lib/evaluation/service";

/** GET /api/v1/interviews/[sessionId]/evaluation — owner status/report. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]/evaluation">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { sessionId } = await ctx.params;
    const state = await getEvaluationState(account.account.userId, sessionId);
    if (state.status === "queued") {
      // The first viewer schedules the worker; the feedback client polls the
      // persisted status and never depends on this request staying open.
      after(() => runEvaluation(sessionId));
    }
    return Response.json(state, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof EvaluationError) {
      return jsonError(error.code === "not_found" ? 404 : 409, error.code, error.message);
    }
    return errorResponse(error);
  }
}
