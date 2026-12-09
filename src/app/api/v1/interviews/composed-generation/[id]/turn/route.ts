import { errorResponse, jsonError, llmErrorProviderResponse, parseJsonBody } from "@/lib/api/respond";
import { LlmError } from "@/lib/ai/llm";
import { requireApiAccount } from "@/lib/auth/guard";
import { AgentError, agentTurnInputSchema, runAgentTurn } from "@/lib/interview/agent";
import { GenerationError, requireComposedOwnership } from "@/lib/interview/generation";

/**
 * POST .../composed-generation/[id]/turn - one planner turn through the
 * caller's configured LLM (custom mode). The generation id is the capability:
 * ownership is checked at the server boundary before any provider call.
 */

/**
 * Replay cache for a retried turn.
 *
 * The browser sends `X-Idempotency-Key`; a retry after a lost response must not
 * bill a second provider call or produce a second reply. The body is part of
 * the key, so a different conversation with the same header is not replayed.
 *
 * This is a per-instance, bounded, short-lived cache: it closes the common
 * retry (same instance, seconds apart) and is honest about its limits. A
 * durable replay store would need a table, which the schema freeze forbids
 * (AGENTS.md section 6), so the residual multi-instance case is recorded in
 * the PR rather than hidden.
 */
const REPLAY_TTL_MS = 5 * 60 * 1000;
const REPLAY_MAX_ENTRIES = 500;
const REPLAY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

interface ReplayEntry {
  at: number;
  body: string;
  result: unknown;
}

const replays = new Map<string, ReplayEntry>();

function replayKey(request: Request, userId: string, generationId: string): string | null {
  const header = request.headers.get("x-idempotency-key")?.trim();
  if (!header || !REPLAY_KEY_PATTERN.test(header)) return null;
  return `${userId}:${generationId}:${header}`;
}

function readReplay(key: string, body: string): unknown | undefined {
  const entry = replays.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at > REPLAY_TTL_MS) {
    replays.delete(key);
    return undefined;
  }
  // A different conversation under the same header is not a retry.
  if (entry.body !== body) return undefined;
  return entry.result;
}

function writeReplay(key: string, body: string, result: unknown): void {
  if (replays.size >= REPLAY_MAX_ENTRIES) {
    const oldest = replays.keys().next();
    if (!oldest.done) replays.delete(oldest.value);
  }
  replays.set(key, { at: Date.now(), body, result });
}

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/v1/interviews/composed-generation/[id]/turn">,
): Promise<Response> {
  const account = await requireApiAccount({ role: "candidate" });
  if (!account) return jsonError(401, "unauthenticated", "Sign in as a candidate first.");
  const userId = account.account.userId;
  const { id } = await ctx.params;
  try {
    await requireComposedOwnership(userId, id);
    const body = agentTurnInputSchema.parse(await parseJsonBody(request));
    const fingerprint = JSON.stringify(body);
    const key = replayKey(request, userId, id);
    if (key) {
      const replayed = readReplay(key, fingerprint);
      if (replayed !== undefined) return Response.json({ result: replayed });
    }
    const result = await runAgentTurn(userId, body);
    if (key) writeReplay(key, fingerprint, result);
    return Response.json({ result });
  } catch (error) {
    if (error instanceof GenerationError && error.code === "not_found") {
      return jsonError(404, error.code, error.message);
    }
    if (error instanceof LlmError) return llmErrorProviderResponse(error);
    if (error instanceof AgentError) {
      const status =
        error.code === "invalid_input" ? 400 : error.code === "category_unavailable" ? 409 : 502;
      return jsonError(status, error.code, error.message);
    }
    // ProviderConfigError and malformed bodies keep their established envelopes.
    return errorResponse(error);
  }
}
