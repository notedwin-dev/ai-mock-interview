/**
 * Composed-planner turn client. It owns the JSON start/turn/complete calls; the
 * planner adapter separately streams ASR/TTS through its own routes. Request
 * bodies and URLs are kept exactly as the route handlers expect.
 */

import type { AgentConfig } from "@/lib/interview/agent";
import {
  TURN_REQUEST_TIMEOUT_MS,
  withRequestDeadline,
} from "@/lib/interview/fetch-with-deadline";

export interface ChatMessage {
  role: "agent" | "candidate";
  content: string;
}

/** The planner result returned by one composed turn. */
export interface AgentResult {
  reply: string;
  missingFields: string[];
  config: AgentConfig | null;
  ready: boolean;
}

export interface ApiError {
  error?: { code: string; message: string };
}

export type ComposedAsrMode = "stream" | "batch";

// Six planner fields need the opening answer plus six answers: the final turn
// POSTs 13 messages. Completion retries reuse the saved config and spend no
// extra turn, so no larger budget is needed.
export const OPENING = "Let's start planning my interview.";

export type JsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; code?: string };

export async function postJson<T>(url: string, body: unknown): Promise<JsonResult<T>> {
  try {
    // Bound the request AND its body read: a stalled planner turn otherwise
    // leaves `busy` set and queues every later answer behind it forever.
    return await withRequestDeadline(TURN_REQUEST_TIMEOUT_MS, async (signal) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      return await readJsonResult<T>(response);
    });
  } catch {
    return { ok: false, message: "The request could not reach the server." };
  }
}

async function readJsonResult<T>(
  response: Response,
  fallbackMessage = "The request could not be completed.",
): Promise<JsonResult<T>> {
  const parsed = (await response.json().catch(() => null)) as (T & ApiError) | null;
  if (!response.ok) {
    return {
      ok: false,
      message: parsed?.error?.message ?? fallbackMessage,
      code: parsed?.error?.code,
    };
  }
  // Headers can arrive before the body; an abort or stalled read rejects the
  // parse even though the status is successful. Callers immediately read
  // fields such as `result` or `sessionId`, so report the unreadable body as a
  // failed request instead of returning `null` behind `ok: true`.
  if (parsed === null) {
    return { ok: false, message: fallbackMessage };
  }
  return { ok: true, data: parsed as T };
}

export async function startComposedGeneration(): Promise<JsonResult<{ id: string }>> {
  try {
    const response = await fetch("/api/v1/interviews/composed-generation", {
      method: "POST",
    });
    return await readJsonResult<{ id: string }>(
      response,
      "Interview generation could not start.",
    );
  } catch {
    return { ok: false, message: "The request could not reach the server." };
  }
}

export function postComposedTurn(
  id: string,
  messages: ChatMessage[],
): Promise<JsonResult<{ result: AgentResult }>> {
  return postJson<{ result: AgentResult }>(
    `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/turn`,
    { messages },
  );
}

export function completeComposedGeneration(
  id: string,
  result: Pick<AgentResult, "config" | "missingFields">,
): Promise<JsonResult<{ invitationPath: string }>> {
  return postJson<{ invitationPath: string }>(
    `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}/complete`,
    { config: result.config, missingFields: result.missingFields },
  );
}
