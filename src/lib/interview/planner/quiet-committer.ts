/**
 * Quiet-commit grace for streamed speech. A plain provider `final` is NOT
 * decisive: it arms a short timer, any newer draft cancels and re-arms it, and
 * only expiry (or an explicit "Done speaking") submits. A decisive completion
 * from the server's Decisions gate calls `commitNow` directly and cancels the
 * same timer.
 */

export const QUIET_COMMIT_MS = 900;

export interface QuietCommitter {
  /** Start (or replace) the grace window for one generation's draft. */
  arm(text: string, id: string): void;
  /** A newer interim/final draft restarts the window with the NEW text. */
  refresh(text: string): void;
  /** Cancel without submitting (mic-off, unmount, provider error). */
  cancel(): void;
  /** Immediate commit (decisive event or manual button); cancels the timer. */
  commitNow(text?: string, id?: string): void;
  isArmed(): boolean;
  armedText(): string;
}

/**
 * After a non-decisive provider boundary the quiet timer holds the earlier
 * segment. Google's next interim/final may contain ONLY the new segment, so
 * append it instead of replacing the armed draft. A cumulative transcript that
 * already starts with the armed text is used as-is. With no timer armed this
 * is the normal same-turn cumulative replacement.
 *
 * `boundaryPrefix` must be the text captured AT the boundary and must not be
 * replaced by the combined result: the provider keeps sending cumulative text
 * for the new segment ("Second", "Second segment"), so feeding the combination
 * back would repeat that segment ("First Second Second segment").
 *
 * Post-boundary text sometimes repeats the prefix ("Hello world," or
 * "Hello world  again") instead of starting from the new segment; the prefix is
 * recognised as already cumulative when it is followed by punctuation or
 * whitespace. The composed planner transport in the shared conversation core is
 * the live caller of this helper.
 */
export function nextDraftText(incoming: string, boundaryPrefix: string | null): string {
  const next = incoming.trim();
  if (boundaryPrefix === null) return next;
  const prefix = boundaryPrefix.trim();
  if (!prefix || !next) return next || prefix;
  if (next === prefix) return next;
  if (next.startsWith(prefix)) {
    // A cumulative update may add punctuation ("Hello world,") or extra
    // whitespace ("Hello world  again") instead of a plain space. Treat any
    // delimiter after the prefix as evidence the prefix is already included;
    // otherwise the combined draft repeats the whole sentence.
    const boundary = next.slice(prefix.length, prefix.length + 1);
    if (boundary === "" || /^[\s\p{P}]/u.test(boundary)) return next;
  }
  return `${prefix} ${next}`;
}

/** Any replacement answer (typed/queued/another path) disarms a pending grace. */
export function clearPendingQuietGrace(committer: QuietCommitter | null): void {
  committer?.cancel();
}

export function createQuietCommitter(
  onCommit: (text: string, id: string) => void,
  options: {
    delayMs?: number;
    schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  } = {},
): QuietCommitter {
  const delayMs = options.delayMs ?? QUIET_COMMIT_MS;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = options.cancelTimer ?? ((handle) => clearTimeout(handle));
  let timer: ReturnType<typeof setTimeout> | null = null;
  let text = "";
  let id = "";
  let token = 0;

  function stop() {
    if (timer !== null) cancelTimer(timer);
    timer = null;
    text = "";
    id = "";
    // Invalidates any already-queued timer callback.
    token += 1;
  }

  function arm(nextText: string, nextId: string) {
    stop();
    const trimmed = nextText.trim();
    if (!trimmed || !nextId) return;
    text = trimmed;
    id = nextId;
    const armed = ++token;
    timer = schedule(() => {
      // A cancelled/re-armed generation must never submit twice or submit
      // text that a newer draft replaced.
      if (timer === null || token !== armed) return;
      const committedText = text;
      const committedId = id;
      timer = null;
      text = "";
      id = "";
      onCommit(committedText, committedId);
    }, delayMs);
  }

  return {
    arm,
    refresh(nextText) {
      if (timer === null) return;
      arm(nextText, id);
    },
    cancel() {
      stop();
    },
    commitNow(overrideText, overrideId) {
      const nextText = (overrideText ?? text).trim();
      const nextId = overrideId ?? id;
      stop();
      if (nextText && nextId) onCommit(nextText, nextId);
    },
    isArmed() {
      return timer !== null;
    },
    armedText() {
      return text;
    },
  };
}
