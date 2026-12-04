/**
 * Speech request/playback helpers for the composed planner adapter.
 *
 * Fish-capable providers answer the streaming route with raw PCM; every other
 * provider keeps the unary blob route. A stream request that rejects before
 * headers arrive (a dropped connection) can still use unary speech while that
 * playback token is current, rather than losing the interviewer's voice.
 */

type PcmBody = NonNullable<Response["body"]>;

export type ComposedSpeech =
  | { mode: "stream"; body: PcmBody; response: Response }
  | { mode: "unary"; response: Response };
const JSON_HEADERS = { "Content-Type": "application/json" };

function postSpeech(url: string, text: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ text }),
  });
}

async function requestUnary(baseUrl: string, text: string): Promise<Response | null> {
  try {
    return await postSpeech(`${baseUrl}/tts`, text);
  } catch {
    // The caller only needs the request outcome; the planner text stays visible.
    return null;
  }
}

/**
 * Fetch the speech for one reply. `isCurrent` is re-read after every await so a
 * superseded or unmounted playback never starts a fallback request or returns
 * audio the hook would then play.
 */
export async function requestComposedSpeech(
  id: string,
  text: string,
  isCurrent: () => boolean,
): Promise<ComposedSpeech | null> {
  const baseUrl = `/api/v1/interviews/composed-generation/${encodeURIComponent(id)}`;
  let response: Response;
  try {
    response = await postSpeech(`${baseUrl}/tts/stream`, text);
  } catch {
    // A rejected stream fetch (for example a connection failure before
    // headers) still has a healthy unary endpoint to try.
    if (!isCurrent()) return null;
    const fallback = await requestUnary(baseUrl, text);
    return fallback?.ok ? { mode: "unary", response: fallback } : null;
  }
  if (!isCurrent()) return null;
  const contentType = response.headers.get("content-type") ?? "";
  if (response.ok && response.body && contentType.startsWith("audio/L16")) {
    return { mode: "stream", body: response.body, response };
  }
  // Non-Fish providers answer the stream route with a unary body; a non-OK
  // stream response (for example a provider without a live socket) falls back
  // to the unary route.
  const fallback = response.ok ? response : await requestUnary(baseUrl, text);
  return fallback?.ok ? { mode: "unary", response: fallback } : null;
}

/**
 * Play one reply's PCM stream and clear the speaking indicator only while this
 * playback is still current. `playPcmStream` rejects a current-generation
 * transport failure; the rejection still propagates so the caller can log or
 * ignore it, but the indicator must not stay stuck on "Speaking".
 */
export async function playComposedStream(input: {
  body: PcmBody;
  isCurrent: () => boolean;
  play: (body: PcmBody) => Promise<void>;
  setSpeaking: (speaking: boolean) => void;
}): Promise<void> {
  try {
    input.setSpeaking(true);
    await input.play(input.body);
  } finally {
    // A superseded token belongs to a newer reply; that reply owns the
    // indicator from the moment it starts.
    if (input.isCurrent()) input.setSpeaking(false);
  }
}

/**
 * Release a unary `<audio>` player before another reply owns output. Clearing
 * `onended` first keeps the old element from clearing the speaking indicator of
 * the playback that replaces it.
 */
export function releaseUnaryPlayback(
  audio: HTMLAudioElement | null,
  objectUrl: string | null,
  revokeObjectUrl: (url: string) => void,
): void {
  if (audio) {
    audio.onended = null;
    audio.pause();
  }
  if (objectUrl) revokeObjectUrl(objectUrl);
}
