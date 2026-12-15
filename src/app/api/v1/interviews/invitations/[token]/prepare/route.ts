import { jsonError } from "@/lib/api/respond";
import { requireApiAccount } from "@/lib/auth/guard";
import { createDefaultRoomStore } from "@/lib/interview/room-store";
import { runtimeModeForSession } from "@/lib/providers/config";
import { warmInterviewProviders, type WarmResult } from "@/lib/providers/warm";

/**
 * POST .../prepare — fail-open pre-join warm-up for the waiting room.
 *
 * The candidate must be signed in and own the invitation's interview. The
 * route only proves admission and hands the session's own runtime mode to the
 * warm-up; it never activates the session, mints a realtime credential,
 * creates a session or writes transcript/credential state. A warming failure
 * is reported in the body and never turns into a non-200: joining must stay
 * possible when a provider is cold or down.
 */
export async function POST(
  _request: Request,
  ctx: { params: Promise<{ token: string }> },
): Promise<Response> {
  try {
    const caller = await requireApiAccount({ role: "candidate" });
    if (!caller) {
      return jsonError(401, "unauthenticated", "Sign in as a candidate to prepare this interview.");
    }

    const { token } = await ctx.params;
    const interview = await createDefaultRoomStore().context(token);
    if (!interview || interview.userId !== caller.session.user.id) {
      return jsonError(404, "invitation_not_found", "This interview link is not available.");
    }
    if (interview.status !== "scheduled" && interview.status !== "active") {
      return jsonError(409, "interview_not_open", "This interview is no longer accepting requests.");
    }

    let result: WarmResult;
    try {
      result = await warmInterviewProviders({
        userId: interview.userId,
        runtimeMode: runtimeModeForSession(interview.runtimeMode),
      });
    } catch {
      // Defence in depth: warmInterviewProviders already swallows per-step
      // failures, but the waiting room must never be blocked by the warm-up.
      result = { ok: false, warmed: [], failed: ["warm"], elapsedMs: 0 };
    }

    return Response.json(result, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    return jsonError(500, "internal_error", "Something went wrong. Try again later.");
  }
}
