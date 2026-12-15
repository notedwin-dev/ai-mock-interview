/**
 * Gemini Live's SMART input transcription returns the cumulative transcript of
 * the whole WebSocket session on every final, while the interview bridge wants
 * one final per answer. These helpers isolate the new tail of a cumulative
 * final so a later answer does not repeat the one already committed.
 *
 * The primary match is character-level: case, whitespace and punctuation are
 * ignored, so SMART rewrites such as `frontend` -> `front end` still align.
 * A word-level fallback accepts a full, in-order match of the committed tokens
 * (for insertions such as `Vue` -> `Vue.js`), but only when the match does not
 * jump across a sentence boundary the committed text did not have. Anything
 * less confident returns the whole incoming text rather than risk dropping
 * candidate speech.
 */

interface NormalizedText {
  /** Lower-case letters and digits only. */
  text: string;
  /** Original UTF-16 index of each normalized code point. */
  origin: number[];
}

interface WordToken {
  start: number;
  end: number;
  /** Lower-case letters and digits in this token, used only for comparison. */
  normalized: string;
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

function normalizeTokenText(value: string): string {
  let text = "";
  for (const char of value) {
    if (/[\p{L}\p{N}]/u.test(char)) {
      text += char.toLowerCase();
    }
  }
  return text;
}

/**
 * Tokenize once so alignment and slicing always share the same offsets. The
 * comparison text is derived per token; re-tokenizing a lower-cased copy could
 * shift indices when a character expands (for example `İ` -> `i` + combining
 * dot).
 */
function tokenizeWords(value: string): WordToken[] {
  const tokens: WordToken[] = [];
  const matcher = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(value)) !== null) {
    tokens.push({
      start: match.index,
      end: match.index + match[0].length,
      normalized: normalizeTokenText(match[0]),
    });
  }
  return tokens;
}

function characterAt(value: string, index: number): string | undefined {
  const codePoint = value.codePointAt(index);
  return codePoint === undefined ? undefined : String.fromCodePoint(codePoint);
}

function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** An em dash separates segments even without surrounding whitespace. */
function containsEmDash(value: string): boolean {
  return value.includes("\u2014");
}

/** Closing quotes and brackets that may trail a sentence terminator. */
const CLOSING_MARK = /["'\u201d\u2019)\]]/u;

interface SentenceBoundaryScan {
  /** UTF-16 units consumed by the terminator run and any trailing closers. */
  length: number;
  /** Whether the consumed run actually separates sentences. */
  isBoundary: boolean;
}

/**
 * A sentence terminator at `start`, including a run of repeated terminators
 * and trailing closing quotes. CJK terminators are unambiguous even without a
 * following space (`。后来`), while ASCII terminators only separate sentences
 * when whitespace or the end of the scanned text follows, so `.js` in `Vue.js`
 * stays internal.
 *
 * The consumed run length is returned even when the run is rejected, so callers
 * can skip past it instead of rescanning every period inside the run. A CJK
 * terminator anywhere in the run makes the whole run a boundary, matching the
 * character-by-character scan this replaces.
 */
function scanSentenceBoundaryAt(
  value: string,
  start: number,
  allowEnd: boolean,
): SentenceBoundaryScan {
  const first = characterAt(value, start);
  if (first === undefined) return { length: 0, isBoundary: false };

  const isCjkTerminator = /[。！？｡]/u.test(first);
  const isAsciiTerminator = /[.!?…]/u.test(first);
  if (!isCjkTerminator && !isAsciiTerminator) {
    return { length: 0, isBoundary: false };
  }

  let hasCjkTerminator = isCjkTerminator;
  let index = start + first.length;
  while (index < value.length) {
    const next = characterAt(value, index);
    if (
      next !== undefined &&
      (/[。！？｡.!?…]/u.test(next) || CLOSING_MARK.test(next))
    ) {
      if (/[。！？｡]/u.test(next)) hasCjkTerminator = true;
      index += next.length;
      continue;
    }
    break;
  }

  const length = index - start;
  if (hasCjkTerminator) return { length, isBoundary: true };
  if (index === value.length) {
    return { length, isBoundary: allowEnd };
  }
  return {
    length,
    isBoundary: /\s/u.test(characterAt(value, index) ?? ""),
  };
}

/**
 * Count sentence separators in a substring that sits between two tokens. The
 * end of the substring is not a real sentence end, so ASCII terminators need
 * actual whitespace after them.
 */
function countSentenceBoundaries(value: string): number {
  let count = 0;
  let index = 0;
  while (index < value.length) {
    const scan = scanSentenceBoundaryAt(value, index, false);
    if (scan.length > 0) {
      if (scan.isBoundary) count += 1;
      // Advance past a rejected terminator run (`.js`) as a whole; scanning
      // each period inside it again would be quadratic.
      index += scan.length;
      continue;
    }
    index += characterAt(value, index)?.length ?? 1;
  }
  return count;
}

/**
 * Walk a token continuation such as `Vue.js` until the first character that
 * starts new speech: whitespace or a sentence separator. The separator itself
 * is consumed so the tail starts at the following word, not at `。`.
 */
function tailStartAfterInternalPunctuation(value: string, start: number): number {
  let index = start;
  while (index < value.length) {
    const char = characterAt(value, index);
    if (char === undefined || /\s/u.test(char)) return index;
    if (containsEmDash(char)) return index + char.length;
    const scan = scanSentenceBoundaryAt(value, index, true);
    if (scan.isBoundary) return index + scan.length;
    // Skip a rejected terminator run (`.js`) in one step.
    index += scan.length > 0 ? scan.length : (char.length ?? 1);
  }
  return index;
}

/**
 * Subtract a normalized character prefix when it ends on a safe boundary.
 * Returns `null` when the prefix cannot be trusted, so the caller can fall
 * back. The boundary check prevents `the` from stripping the start of
 * `theater`; punctuation glued to the next word (`Vue.js`) is part of the same
 * token, so the committed span extends through that token instead of starting
 * at `js`.
 */
function subtractNormalizedPrefix(
  after: string,
  normalizedBefore: NormalizedText,
  normalizedAfter: NormalizedText,
): string | null {
  // `origin` has one entry per normalized code point, so measure the prefix
  // in code points too. Using the UTF-16 `text.length` mixed units and drifted
  // past the first word for supplementary-plane characters such as `𐐀`.
  const prefixLength = normalizedBefore.origin.length;
  if (prefixLength === 0) return null;
  if (!normalizedAfter.text.startsWith(normalizedBefore.text)) return null;
  if (prefixLength === normalizedAfter.origin.length) return "";

  const previousIndex = normalizedAfter.origin[prefixLength - 1]!;
  const nextIndex = normalizedAfter.origin[prefixLength]!;
  const previousLength = characterAt(after, previousIndex)?.length ?? 1;
  const previousEnd = previousIndex + previousLength;
  if (nextIndex < previousEnd) return null;
  const between = after.slice(previousEnd, nextIndex);

  // Adjacent word characters mean the prefix ended inside a longer word
  // (`the` inside `theater`), so the prefix cannot be trusted.
  if (
    between.length === 0 &&
    isWordCharacter(characterAt(after, previousIndex)) &&
    isWordCharacter(characterAt(after, nextIndex))
  ) {
    return null;
  }

  let cut = nextIndex;
  if (
    !/\s/u.test(between) &&
    countSentenceBoundaries(between) === 0 &&
    !containsEmDash(between)
  ) {
    // No whitespace or sentence/segment separator between the matched word and
    // the next word means the intervening punctuation is internal to the token
    // (`Vue.js`, `e-mail`). Stop at the first later sentence separator. An em
    // dash is a segment boundary, so words after it are new speech.
    cut = tailStartAfterInternalPunctuation(after, nextIndex);
  }
  return after.slice(cut).trim();
}

/**
 * Match every baseline token in order from the first incoming token, rejecting
 * an alignment that crosses more sentence boundaries than the corresponding
 * baseline span. A rewritten baseline such as `I used Vue` inside
 * `I used React. I also used Vue ...` must not match `I used` in one sentence
 * and `Vue` in the next; that would drop the new sentence. Same-sentence
 * insertions such as `Vue.js` stay eligible because their punctuation is
 * internal.
 */
function matchBaselineTokens(
  before: string,
  after: string,
  beforeTokens: WordToken[],
  afterTokens: WordToken[],
): number[] | null {
  if (beforeTokens.length === 0) return null;
  if (afterTokens.length < beforeTokens.length) return null;
  if (beforeTokens[0]!.normalized !== afterTokens[0]!.normalized) return null;

  const matched = [0];
  let previousIncoming = 0;
  for (let index = 1; index < beforeTokens.length; index += 1) {
    const baselineToken = beforeTokens[index]!;
    const previousBaselineToken = beforeTokens[index - 1]!;
    const baselineBoundaries = countSentenceBoundaries(
      before.slice(previousBaselineToken.end, baselineToken.start),
    );

    let found = -1;
    for (let candidate = previousIncoming + 1; candidate < afterTokens.length; candidate += 1) {
      if (afterTokens[candidate]!.normalized !== baselineToken.normalized) continue;
      const incomingGap = after.slice(
        afterTokens[previousIncoming]!.end,
        afterTokens[candidate]!.start,
      );
      if (countSentenceBoundaries(incomingGap) > baselineBoundaries) {
        // A later candidate can only be further away, so no alignment can
        // recover once the first match already crosses an extra boundary.
        return null;
      }
      found = candidate;
      break;
    }
    if (found === -1) return null;
    matched.push(found);
    previousIncoming = found;
  }
  return matched;
}

/**
 * Skip tokens glued to the last matched token by internal punctuation, then
 * return the text after the next new-speech boundary (whitespace, an em dash
 * or a sentence separator).
 */
function remainderAfterMatchedToken(
  after: string,
  tokens: WordToken[],
  matchedIndex: number,
): string {
  let nextIndex = matchedIndex + 1;
  while (nextIndex < tokens.length) {
    const gap = after.slice(tokens[nextIndex - 1]!.end, tokens[nextIndex]!.start);
    if (
      /\s/u.test(gap) ||
      countSentenceBoundaries(gap) > 0 ||
      containsEmDash(gap)
    ) {
      break;
    }
    nextIndex += 1;
  }

  const next = tokens[nextIndex];
  if (!next) return "";
  return after.slice(next.start).trim();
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

  // A provider rewrite that only changes case, spacing or punctuation is the
  // same answer, not a new tail.
  if (
    normalizedBefore.text.length > 0 &&
    normalizedBefore.text === normalizedAfter.text
  ) {
    return "";
  }

  const prefixDelta = subtractNormalizedPrefix(after, normalizedBefore, normalizedAfter);
  if (prefixDelta !== null) return prefixDelta;

  const beforeTokens = tokenizeWords(before);
  const afterTokens = tokenizeWords(after);
  const matched = matchBaselineTokens(before, after, beforeTokens, afterTokens);
  if (matched) {
    return remainderAfterMatchedToken(after, afterTokens, matched[matched.length - 1]!);
  }

  return after;
}

/** Lower-case letters and digits only: stale-snapshot comparison ignores formatting. */
function comparableTranscript(text: string): string {
  let comparable = "";
  for (const char of text) {
    if (/[\p{L}\p{N}]/u.test(char)) comparable += char.toLowerCase();
  }
  return comparable;
}

interface CumulativeWord {
  /** UTF-16 index where this word starts in the provider text. */
  start: number;
  /** Lower-case word used for alignment. */
  normalized: string;
}

function cumulativeWords(text: string): CumulativeWord[] {
  const words: CumulativeWord[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    words.push({ start: match.index ?? 0, normalized: match[0].toLowerCase() });
  }
  return words;
}

/** Shortest committed run that is treated as a repeated answer at the end. */
const CUMULATIVE_SUFFIX_MIN_WORDS = 2;
const CUMULATIVE_ANCHOR_MAX_WORDS = 12;
/** Shortest anchor trusted to locate where the committed text ends. */
const CUMULATIVE_ANCHOR_MIN_WORDS = 6;
/** Words compared when checking that a snapshot still carries the committed opening. */
const CUMULATIVE_OPENING_WORDS = 4;
/**
 * Shortest snapshot that can be dismissed as a replay of committed text. A
 * shorter one is treated as a restarted answer: "I used React." after a long
 * committed sentence is new speech that merely prefixes it.
 */
const CUMULATIVE_STALE_MIN_WORDS = 6;

/**
 * Index in `incoming` where a trailing repeat of the committed text begins, or
 * -1. A provider that appends the previous answer to the new one (instead of
 * the other way round) would otherwise mingle two answers into one.
 *
 * The repeat must start a new segment: `Junior frontend engineer. Mixed
 * interview.` repeats a whole previous answer, while `I prefer a mixed
 * interview.` merely ends with the same two words and is one sentence.
 */
function cumulativeTrailingRepeatCut(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): number {
  if (committed.length < CUMULATIVE_SUFFIX_MIN_WORDS) return -1;
  if (incoming.length <= committed.length) return -1;
  const start = incoming.length - committed.length;
  for (let offset = 0; offset < committed.length; offset += 1) {
    if (incoming[start + offset]!.normalized !== committed[offset]!.normalized) return -1;
  }
  return start;
}

/**
 * True when `text` ends at a sentence or segment boundary. A quoted or
 * parenthesised sentence ends in `."` or `.)`, so the closing marks that
 * `scanSentenceBoundaryAt` folds into the terminator run are skipped first.
 */
function endsAtSegmentBoundary(text: string): boolean {
  const chars = Array.from(text.trimEnd());
  let end = chars.length - 1;
  while (end >= 0 && CLOSING_MARK.test(chars[end]!)) end -= 1;
  if (end < 0) return false;
  const last = chars[end]!;
  return /[.!?…。！？｡]/u.test(last) || last === "\u2014";
}

/**
 * True while a snapshot still carries the beginning of the committed text, so
 * an anchor inside it describes the same answer. A revision inside the opening
 * is tolerated; a different opening means the provider restarted.
 */
function sharesCommittedOpening(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): boolean {
  if (committed.length === 0 || incoming.length === 0) return false;
  if (committed[0]!.normalized !== incoming[0]!.normalized) return false;
  const compared = Math.min(CUMULATIVE_OPENING_WORDS, committed.length, incoming.length);
  let matches = 0;
  for (let index = 0; index < compared; index += 1) {
    if (committed[index]!.normalized === incoming[index]!.normalized) matches += 1;
  }
  // Allow one revised word inside the opening (SMART re-decodes as it grows).
  return matches >= Math.max(2, compared - 1);
}

/**
 * Index in `incoming` just past the earliest occurrence of the longest trailing
 * run of `committed` words, or -1 when no run of the minimum length occurs.
 */
function cumulativeAnchorCut(
  committed: readonly CumulativeWord[],
  incoming: readonly CumulativeWord[],
): number {
  const longest = Math.min(CUMULATIVE_ANCHOR_MAX_WORDS, committed.length, incoming.length);
  for (let size = longest; size >= CUMULATIVE_ANCHOR_MIN_WORDS; size -= 1) {
    const anchor = committed.slice(committed.length - size);
    for (let start = 0; start + size <= incoming.length; start += 1) {
      let matches = true;
      for (let offset = 0; offset < size; offset += 1) {
        if (incoming[start + offset]!.normalized !== anchor[offset]!.normalized) {
          matches = false;
          break;
        }
      }
      if (matches) return start + size;
    }
  }
  return -1;
}

/** How a provider cumulative snapshot relates to what a bridge already has. */
export type CumulativeReduction =
  /** Words after the committed prefix: the new tail of the open answer. */
  | { kind: "tail"; delta: string }
  /** The snapshot repeats already-delivered text only; it contributes nothing. */
  | { kind: "stale" }
  /** The provider restarted its cumulative; the snapshot is a whole new answer. */
  | { kind: "restart"; delta: string };

/**
 * Reduce a provider cumulative snapshot to the words that are new speech.
 *
 * `subtractCommittedText` aligns the committed prefix exactly and returns the
 * whole incoming text once SMART has revised a word inside it. On a long-lived
 * bridge that fallback replays every earlier answer into the next one, which is
 * how committed answers leak into later transcripts. The guards below keep one
 * contribution per spoken word without losing a restarted answer:
 *  - a snapshot that only repeats text the provider already delivered (a stale
 *    or rolled-back hypothesis) is not new speech;
 *  - a snapshot whose trailing committed words are still intact (a SMART
 *    revision left them untouched) yields only what follows them;
 *  - a snapshot that appends the committed answer after the new one keeps only
 *    the leading answer;
 *  - otherwise the provider restarted its cumulative, so the whole snapshot is
 *    the new answer.
 *
 * `baseline` is the raw cumulative at the last committed boundary and
 * `watermark` the furthest snapshot already seen on this bridge. Both live
 * routes (interview room and planner) must call this instead of
 * `subtractCommittedText` directly, or their transcripts diverge.
 */
export function reduceCumulativeSnapshot(
  baseline: string,
  watermark: string,
  raw: string,
): CumulativeReduction {
  const delta = subtractCommittedText(baseline, raw);
  if (delta !== raw) return { kind: "tail", delta };

  const incomingWords = cumulativeWords(raw);
  if (watermark) {
    const delivered = comparableTranscript(watermark);
    const incoming = comparableTranscript(raw);
    if (incoming.length > 0 && incoming.length < delivered.length && delivered.startsWith(incoming)) {
      // A shorter snapshot is either a retraction of words this segment has not
      // settled yet (SMART replaces its buffer) or a replay of committed text.
      const unsettled = delivered.slice(comparableTranscript(baseline).length);
      if (unsettled.length > incoming.length && unsettled.startsWith(incoming)) {
        return { kind: "restart", delta: raw };
      }
      // Whole earlier answers are the replay shape; a short snapshot that only
      // prefixes a longer answer is a restarted answer and must be kept.
      if (incomingWords.length >= CUMULATIVE_STALE_MIN_WORDS) return { kind: "stale" };
      return { kind: "restart", delta: raw };
    }
  }

  if (baseline) {
    const committed = cumulativeWords(baseline);
    // A provider that appends the new answer in front of the previous one puts
    // the committed answer at the end of the snapshot. Strip it instead of
    // committing two answers as one.
    const repeat = cumulativeTrailingRepeatCut(committed, incomingWords);
    if (repeat !== -1) {
      const lead = raw.slice(0, incomingWords[repeat]!.start);
      // Only a repeat that starts a new sentence is the reordered-answer shape;
      // a sentence that merely ends with the same words keeps them.
      if (
        endsAtSegmentBoundary(lead) &&
        cumulativeWords(lead).length >= CUMULATIVE_SUFFIX_MIN_WORDS
      ) {
        return { kind: "tail", delta: lead.trim() };
      }
    }
    // Only anchor inside a snapshot that still carries the committed opening.
    // Otherwise the provider restarted and the snapshot is a new answer that
    // merely shares its tail with the committed text.
    if (sharesCommittedOpening(committed, incomingWords)) {
      const cut = cumulativeAnchorCut(committed, incomingWords);
      if (cut !== -1) {
        const next = incomingWords[cut];
        const tail = next ? raw.slice(next.start).trim() : "";
        return tail ? { kind: "tail", delta: tail } : { kind: "stale" };
      }
    }
  }

  return { kind: "restart", delta: raw };
}
