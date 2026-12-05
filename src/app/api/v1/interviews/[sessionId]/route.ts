import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { deleteOwnInterview, getOwnInterviewTranscript } from "@/lib/interview/service";

/** GET /api/v1/interviews/[sessionId] — the owner's session + transcript. */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { sessionId } = await ctx.params;
    return Response.json(await getOwnInterviewTranscript(account.account.userId, sessionId));
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/[sessionId]">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { sessionId } = await ctx.params;
    await deleteOwnInterview(account.account.userId, sessionId);
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
