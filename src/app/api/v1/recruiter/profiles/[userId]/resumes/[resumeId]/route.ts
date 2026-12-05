import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { getSharedResumeForRecruiter } from "@/lib/profile/service";
import { safeContentDispositionFileName } from "@/lib/profile/resume-file";
import { getObjectStore } from "@/lib/storage";

/**
 * GET /api/v1/recruiter/profiles/[userId]/resumes/[resumeId] — consent-gated
 * download (FR-RECRUITER-004). Consent and public visibility are re-checked on
 * every request, so revoking sharing ends recruiter access immediately.
 */
export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/recruiter/profiles/[userId]/resumes/[resumeId]">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "recruiter" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a recruiter first.");

  try {
    const { userId, resumeId } = await ctx.params;
    const meta = await getSharedResumeForRecruiter(userId, resumeId);
    if (!meta) return jsonError(404, "not_found", "Resume not found.");
    const bytes = await getObjectStore().getObject(meta.storageKey);
    if (!bytes) return jsonError(404, "not_found", "The stored file is missing.");

    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "Content-Type": meta.mimeType,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": `attachment; filename="${safeContentDispositionFileName(meta.originalFileName)}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
