import { z } from "zod";
import { InvalidJsonBodyError, jsonError, parseJsonBody } from "@/lib/api/respond";
import { isFishAudio } from "@/lib/ai/tts";
import { streamFishTts } from "@/lib/ai/fish-tts-stream";
import { requireApiAccount } from "@/lib/auth/guard";
import { GenerationError, requireComposedOwnership } from "@/lib/interview/generation";
import { TTS_SETUP_REQUIRED } from "@/lib/interview/labels";
import { resolveForOutboundCall } from "@/lib/providers/config";

// Fish free tier can take ~60 s to synthesize a long reply; the default 30 s
// deadline truncated the audio mid-sentence.
export const maxDuration = 300;

const bodySchema = z
  .object({ text: z.string().trim().min(1).max(2000) })
  .strict();

/**
 * POST .../composed-generation/[id]/tts/stream
 *
 * Streams raw 24 kHz mono 16-bit PCM chunks from Fish Audio's live TTS socket
 * as they are generated. The browser plays them through Web Audio, so the
 * candidate hears the first sentence while the provider is still synthesising
 * the rest. Non-Fish providers keep the unary `/tts` route; this endpoint
 * fails closed with `stream_unsupported` instead of silently changing wire.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/tts/stream">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;

  let body: { text: string };
  try {
    body = bodySchema.parse(await parseJsonBody(request));
  } catch (error) {
    if (error instanceof InvalidJsonBodyError) {
      return jsonError(400, "invalid_input", error.message);
    }
    if (error instanceof z.ZodError) {
      return jsonError(400, "invalid_input", "A short interviewer message is required.");
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }

  // Ownership and provider resolution are each a round trip to the database and
  // neither needs the other's result, so they run together. On a cold function
  // the round trip that is saved is a visible slice of the wait the candidate
  // notices between the reply text appearing and the first audio sample.
  const [owner, voice] = await Promise.allSettled([
    requireComposedOwnership(userId, id),
    resolveForOutboundCall(userId, "tts"),
  ]);
  if (owner.status === "rejected") {
    const error: unknown = owner.reason;
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    return jsonError(500, "internal_error", "Something went wrong. Try again.");
  }
  if (voice.status === "rejected") {
    return jsonError(409, "voice_not_configured", TTS_SETUP_REQUIRED);
  }

  const resolved = voice.value;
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
      void streamFishTts(route, body.text, {
        signal: request.signal,
        onAudio(chunk) {
          controller.enqueue(chunk);
        },
      })
        .then(() => controller.close())
        .catch((error: unknown) => {
          // Once headers are sent the client sees a broken stream; the route
          // cannot switch to JSON at this point. Never forward provider text.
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
