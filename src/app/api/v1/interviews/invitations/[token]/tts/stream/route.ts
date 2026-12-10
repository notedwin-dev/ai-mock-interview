import { z } from "zod";
import { InvalidJsonBodyError, jsonError, parseJsonBody } from "@/lib/api/respond";
import { isFishAudio } from "@/lib/ai/tts";
import { streamFishTts } from "@/lib/ai/fish-tts-stream";
import { resolveInvitation } from "@/lib/interview/invitations";
import { TTS_SETUP_REQUIRED } from "@/lib/interview/labels";
import { db } from "@/lib/db";
import { resolveForOutboundCall } from "@/lib/providers/config";

// Fish free tier can take ~60 s to synthesize a long reply; the default 30 s
// deadline truncated the audio mid-sentence.
export const maxDuration = 300;

const bodySchema = z.object({ sequenceNumber: z.number().int().positive() }).strict();

/**
 * POST /api/v1/interviews/invitations/[token]/tts/stream
 *
 * Streams the interviewer's persisted message as 24 kHz PCM for Fish Audio.
 * The client sends only the transcript sequence number, never arbitrary text:
 * the token is a capability for one interview, not a general TTS proxy.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/invitations/[token]/tts/stream">,
): Promise<Response> {
  const { token } = await ctx.params;
  const interview = await resolveInvitation(token);
  if (!interview) {
    return jsonError(404, "invitation_not_found", "This interview link is not available.");
  }

  let body: { sequenceNumber: number };
  try {
    body = bodySchema.parse(await parseJsonBody(request));
  } catch (error) {
    if (error instanceof InvalidJsonBodyError) {
      return jsonError(400, "invalid_input", error.message);
    }
    return jsonError(400, "invalid_input", "A persisted interviewer message is required.");
  }

  const message = await db.conversationMessage.findFirst({
    where: {
      sessionId: interview.sessionId,
      sequenceNumber: body.sequenceNumber,
      speakerType: "interviewer",
    },
    select: { contentText: true },
  });
  if (!message) {
    return jsonError(404, "not_found", "That interviewer message was not found.");
  }

  const session = await db.interviewSession.findUnique({
    where: { sessionId: interview.sessionId },
    select: { userId: true },
  });
  if (!session) {
    return jsonError(404, "invitation_not_found", "This interview link is not available.");
  }

  let resolved;
  try {
    // A persisted interviewer reply is composed-pipeline speech: resolve it
    // mode-agnostically (see the rule in room.ts) so a realtime session whose
    // realtime row does not carry tts can still stream its typed reply. The
    // composed voice must come from a validated row -- mode-agnostic never
    // means accepting an unvalidated credential.
    resolved = await resolveForOutboundCall(session.userId, "tts", {
      ignoreActiveMode: true,
      requireValidated: true,
    });
  } catch {
    return jsonError(409, "voice_not_configured", TTS_SETUP_REQUIRED);
  }
  const route = {
    providerName: resolved.providerName,
    providerType: resolved.providerType,
    baseUrl: resolved.baseUrl,
    modelId: resolved.modelId,
    apiKey: resolved.apiKey,
    voiceId: resolved.voiceId,
  };
  if (!isFishAudio(route)) {
    return jsonError(
      409,
      "stream_unsupported",
      "The configured voice provider does not support streamed speech.",
    );
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      void streamFishTts(route, message.contentText, {
        signal: request.signal,
        onAudio(chunk) {
          controller.enqueue(chunk);
        },
      })
        .then(() => controller.close())
        .catch((error: unknown) => {
          controller.error(error instanceof Error ? error : new Error("Voice stream failed."));
        });
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "audio/L16; rate=24000; channels=1",
      "cache-control": "no-store",
      "x-audio-sample-rate": "24000",
      "x-audio-channels": "1",
    },
  });
}
