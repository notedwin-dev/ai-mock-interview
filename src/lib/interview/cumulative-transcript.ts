/**
 * Gemini Live's SMART input transcription returns the cumulative transcript of
 * the whole WebSocket session on every final, while the interview bridge wants
 * one final per answer. These helpers isolate the new tail of a cumulative
 * final so a later answer does not repeat the one already committed.
 *
 * The primary match is character-level: case, whitespace and punctuation are
 * ignored, so SMART rewrites such as `frontend` -> `front end` still align.
 * A word-level fallback only accepts a full, in-order match of the committed
 * tokens (for insertions such as `Vue` -> `Vue.js`); anything less confident
 * returns the whole incoming text rather than risk dropping candidate speech.
 */

interface NormalizedText {
  /** Lower-case letters and digits only. */
  text: string;
  /** Original index of each normalized character. */
  origin: number[];
}

interface WordToken {
  start: number;
  end: number;
}

function normalizeWithOrigin(value: string): NormalizedText {
  let text = "";
  const origin: number[] = [];
  let index = 0;
  for (const char of value) {
    if (/[\p{L}\p{N}]/u.test(char)) {
      for (const lower of char.toLowerCase()) {
        text += lower;
        origin.push(index);
      }
    }
    index += char.length;
  }
  return { text, origin };
}

function wordsWithOffsets(value: string): WordToken[] {
  const tokens: WordToken[] = [];
  const matcher = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(value)) !== null) {
    tokens.push({ start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}

function wordText(value: string): string[] {
  return value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** Cardinally matched incoming indices for the baseline words (LCS). */
function lcsIncomingIndices(baseline: string[], incoming: string[]): number[] {
  const rows = baseline.length + 1;
  const cols = incoming.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = baseline.length - 1; i >= 0; i -= 1) {
    for (let j = incoming.length - 1; j >= 0; j -= 1) {
      table[i]![j] =
        baseline[i] === incoming[j]
          ? table[i + 1]![j + 1]! + 1
          : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }

  const matched: number[] = [];
  let i = 0;
  let j = 0;
  while (i < baseline.length && j < incoming.length) {
    if (baseline[i] === incoming[j]) {
      matched.push(j);
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matched;
}

/**
 * Return the part of `incoming` that is not already covered by `committed`.
 * `committed` is the previous raw SMART final for this provider session.
 */
export function subtractCommittedText(committed: string, incoming: string): string {
  const before = committed.trim();
  const after = incoming.trim();
  if (!before) return after;
  if (!after) return "";
  if (after === before) return "";

  const normalizedBefore = normalizeWithOrigin(before);
  const normalizedAfter = normalizeWithOrigin(after);
  const prefixLength = normalizedBefore.text.length;

  // Fast, high-confidence path: normalized characters are an exact prefix.
  // The boundary check prevents `the` from stripping the start of `theater`.
  if (
    prefixLength > 0 &&
    normalizedAfter.text.startsWith(normalizedBefore.text) &&
    prefixLength < normalizedAfter.text.length
  ) {
    const boundary = normalizedAfter.origin[prefixLength]!;
    const previous = after[boundary - 1];
    const next = after[boundary];
    if (!(isWordCharacter(previous) && isWordCharacter(next))) {
      const remaining = after.slice(boundary).trim();
      return remaining;
    }
  }

  // Fallback for inserted words/punctuation (`Vue` -> `Vue.js`). Only a full
  // in-order match of every committed token is trusted; a substituted word
  // means SMART changed the earlier answer, so keep the whole incoming text.
  const beforeWords = wordText(before);
  const afterWords = wordText(after);
  if (beforeWords.length > 0) {
    const matched = lcsIncomingIndices(beforeWords, afterWords);
    if (matched.length === beforeWords.length && matched[0] === 0) {
      const tokens = wordsWithOffsets(after);
      const lastMatched = matched[matched.length - 1]!;
      const next = tokens[lastMatched + 1];
      if (!next) return "";
      return after.slice(next.start).trim();
    }
  }

  return after;
}
