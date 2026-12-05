import { requireApiAccount } from "@/lib/auth/guard";
import { errorResponse, jsonError } from "@/lib/api/respond";
import { getOwnInterviewTranscript } from "@/lib/interview/service";

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");

  try {
    const { sessionId } = await ctx.params;
    const { session, messages } = await getOwnInterviewTranscript(
      account.account.userId,
      sessionId,
    );
    const lines = [
      `AIMIS interview transcript`,
      `Role: ${session.jobRole}`,
      `Category: ${session.categoryNameSnapshot}`,
      `Evaluation mode: ${session.evaluationMode}`,
      `Status: ${session.status}`,
      `Created: ${session.createdAt}`,
      "",
      ...messages.map(
        (message) => `[${message.sequenceNumber}] ${message.speakerType}: ${message.contentText}`,
      ),
    ];
    return new Response(lines.join("\n"), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Disposition": `attachment; filename="aimis-transcript-${session.sessionId}.txt"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
