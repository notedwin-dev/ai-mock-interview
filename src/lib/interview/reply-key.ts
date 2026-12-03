import { createHash } from "node:crypto";

/**
 * Reply keys are derived from the candidate turn key and live in a namespace
 * that a client-supplied idempotency key cannot express: `~` is outside
 * IDEMPOTENCY_KEY_PATTERN. The session-wide unique index therefore cannot
 * confuse an interviewer reply with a candidate answer.
 */
export const REPLY_KEY_PREFIX = "~reply~";

const REPLY_KEY_DIGEST_CONTEXT = "room-reply";

function replyKeyDigest(candidateKey: string): string {
  return createHash("sha256")
    .update(`${REPLY_KEY_DIGEST_CONTEXT}:${candidateKey}`)
    .digest("hex");
}

/**
 * Durable key that associates one interviewer reply with the candidate turn key
 * that generated it. The 64-character digest keeps the prefixed key inside the
 * message idempotencyKey column limit (100) for every valid candidate key.
 */
export function replyIdempotencyKey(candidateKey: string): string {
  return `${REPLY_KEY_PREFIX}${replyKeyDigest(candidateKey)}`;
}

/**
 * Bare digest used by replies persisted before reply keys were namespaced.
 * Kept so those rows stay replayable after the prefix was introduced.
 */
export function legacyReplyIdempotencyKey(candidateKey: string): string {
  return replyKeyDigest(candidateKey);
}

/**
 * Every stored key that may identify the reply for a derived reply key. New
 * writes use the prefixed key; reads must also find the pre-prefix digest so a
 * retry can replay a reply saved by an earlier deployment.
 */
export function replyKeyLookupKeys(replyKey: string): string[] {
  return replyKey.startsWith(REPLY_KEY_PREFIX)
    ? [replyKey, replyKey.slice(REPLY_KEY_PREFIX.length)]
    : [replyKey];
}
