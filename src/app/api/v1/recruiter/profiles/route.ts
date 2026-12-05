import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { listPublicProfiles } from "@/lib/profile/service";

/**
 * GET /api/v1/recruiter/profiles — recruiter discovery (FR-RECRUITER-002).
 * Role-gated at the server boundary; the service returns only explicitly
 * public, active candidate profiles.
 */
export async function GET(request: Request): Promise<Response> {
  const account = await requireApiAccount({ role: "recruiter" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a recruiter first.");

  try {
    const url = new URL(request.url);
    const query = url.searchParams.get("q") ?? undefined;
    const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    const profiles = await listPublicProfiles({
      query,
      limit: Number.isFinite(parsedLimit) ? parsedLimit : undefined,
    });
    return Response.json({ profiles });
  } catch (error) {
    return errorResponse(error);
  }
}
