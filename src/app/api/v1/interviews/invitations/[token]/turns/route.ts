// Privacy-safe LLM errors and the TT-8 boundary parser are both needed here.
import { after } from "next/server";
import { jsonError, llmErrorProviderResponse, parseJsonBody, providerConfigErrorResponse } from "@/lib/api/respond";
import { LlmError } from "@/lib/ai/llm";
import { synthesizeSpeech, TtsError } from "@/lib/ai/tts";
import { ensureAndRunEvaluation } from "@/lib/evaluation/service";
import type { ProviderRoute } from "@/lib/providers/provider-route";
import { ProviderConfigError, resolveForOutboundCall } from "@/lib/providers/config";
import { resolveInvitation } from "@/lib/interview/invitations";
import { RoomError, runRoomTurn } from "@/lib/interview/room";
import { createDefaultRoomStore } from "@/lib/interview/room-store";

/**
 * Token-scoped room transcript (FR-INTERVIEW-004/008): the link is the only
 * capability. GET reads this interview's chronological messages; POST runs one
 * candidate turn plus the interviewer response and returns the updated
 * transcript. No account session and no other interview data is involved.
 */
function mapError(error: unknown): Response {
  if (error instanceof RoomError) {
    const status =
      error.code === "invitation_not_found"
        ? 404
        : error.code === "invalid_state" ||
            error.code === "tts_unavailable" ||
            // A stale answer is a 409 like invalid_state but keeps its own
            // code: the composed transport must tell it apart to release the
            // owed voice answer instead of blocking microphone restart.
            error.code === "stale_answer"
          ? 409
          : 400;
    return jsonError(status, error.code, error.message);
  }
  if (error instanceof TtsError) {
    // Wire failures are already credential-free; keep the stable envelope.
    return jsonError(409, "tts_unavailable", error.message);
  }
  if (error instanceof ProviderConfigError) {
    // A realtime session can lack a validated composed LLM row. That is a
    // setup problem the candidate can act on, so return its stable envelope
    // instead of a generic 500.
    return providerConfigErrorResponse(error);
  }
  if (error instanceof LlmError) {
    return llmErrorProviderResponse(error);
  }
  return jsonError(500, "internal_error", "Something went wrong. Try again.");
}

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/turns">,
): Promise<Response> {
  try {
    const { token } = await ctx.params;
    const interview = await resolveInvitation(token);
    if (!interview) {
      return jsonError(404, "invitation_not_found", "This interview link is not available.");
    }
    const messages = await createDefaultRoomStore().messages(interview.sessionId);
    return Response.json({ messages });
  } catch (error) {
    return mapError(error);
  }
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/turns">,
): Promise<Response> {
  try {
    const { token } = await ctx.params;
    let body: unknown;
    try {
      body = await parseJsonBody(request);
    } catch {
      return jsonError(400, "invalid_input", "A valid interview turn is required.");
    }
    const result = await runRoomTurn(token, body, {
      // The room engine receives the speaker route only here, at the server
      // boundary. In custom mode a missing/unsupported TTS route fails the
      // turn with a setup-required envelope; realtime rooms do not use
      // this route at all.
      // Fish voice is streamed by the browser after the text lands; other
      // providers keep the unary audio in this response.
      deferTts: true,
      tts: {
        resolveRoute: async (userId: string): Promise<ProviderRoute | null> => {
          try {
            // Typed-turn speech is a composed capability: resolve it
            // mode-agnostically (see the rule in room.ts), because a realtime
            // provider row need not also carry tts. It must still be a
            // validated row: the selected runtime decides the pipeline, the
            // composed voice is never an unvalidated credential.
            const resolved = await resolveForOutboundCall(userId, "tts", {
              ignoreActiveMode: true,
              requireValidated: true,
            });
            return {
              providerName: resolved.providerName,
              providerType: resolved.providerType,
              baseUrl: resolved.baseUrl,
              modelId: resolved.modelId,
              apiKey: resolved.apiKey,
              voiceId: resolved.voiceId,
            };
          } catch {
            return null;
          }
        },
        synthesize: synthesizeSpeech,
      },
    });
    if (result.endCall) {
      const finished = await resolveInvitation(token).catch(() => null);
      if (finished) {
        // Do not hold the final turn response for a scorer call. The queued
        // row is durable, and the feedback GET remains the recovery path.
        try {
          after(() => ensureAndRunEvaluation(finished.sessionId));
        } catch {
          // Route unit tests have no request store; the feedback GET recovers.
        }
      }
    }
    return Response.json(result);
  } catch (error) {
    return mapError(error);
  }
}
