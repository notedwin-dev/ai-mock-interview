import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { getPublicProfileDetail } from "@/lib/profile/service";

/**
 * GET /api/v1/recruiter/profiles/[userId] — allowlisted public profile plus
 * the candidate's explicitly shared resumes (FR-RECRUITER-003/004).
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/recruiter/profiles/[userId]">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "recruiter" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a recruiter first.");

  try {
    const { userId } = await ctx.params;
    const profile = await getPublicProfileDetail(userId);
    if (!profile) return jsonError(404, "not_found", "Profile not found.");
    return Response.json({ profile });
  } catch (error) {
    return errorResponse(error);
  }
}
