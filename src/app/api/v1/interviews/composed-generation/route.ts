import { errorResponse, jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import { GenerationError, startComposedGeneration } from "@/lib/interview/generation";

/**
 * POST /api/v1/interviews/composed-generation — start a custom-mode voice
 * planner session (ADR-006 Option B). The record is owner-scoped; unlike the
 * realtime path no LiveKit token is minted and no realtime agent is dispatched.
 */
export async function POST(): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  try {
    return Response.json(await startComposedGeneration(account.account.userId), { status: 201 });
  } catch (error) {
    if (error instanceof GenerationError) {
      return jsonError(error.code === "not_found" ? 404 : 409, error.code, error.message);
    }
    return errorResponse(error);
  }
}
