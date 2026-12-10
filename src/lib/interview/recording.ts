/**
 * Browser-only camera recorder for the candidate's own review.
 *
 * The stream is video only (no audio constraints are requested) and is recorded
 * locally with MediaRecorder. Nothing here talks to a provider; the only
 * network call is the bounded multipart upload in `uploadRecording`.
 */
import {
  RECORDING_CONSENT_VERSION,
  normalizeRecordingMimeType,
  type RecordingMimeType,
} from "./recording-policy";
import {
  createRecordingMixer,
  type RecordingMixer,
} from "./recording-audio";

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
  // Safari-family browsers may only expose MP4 recording; the upload route
  // accepts it as the documented fallback.
  "video/mp4",
] as const;

/**
 * Small enough that a review clip stays under Vercel's ~4.5 MB buffered
 * limit: 150 kbps is ~1.1 MB per minute at 320x240. Neon's presigned URLs are
 * rejected by this storage endpoint, so the browser cannot bypass the function
 * limit yet; the quality stays modest until they work.
 */
const VIDEO_BITS_PER_SECOND = 150_000;

/** Stop by itself so a long session cannot silently exceed the upload budget. */
const MAX_RECORDING_MS = 180_000;

const RECORDING_SIZE = {
  width: { ideal: 320 },
  height: { ideal: 240 },
  frameRate: { ideal: 15, max: 15 },
} as const;

/** Emit data periodically so a long interview never buffers one huge blob. */
const RECORDER_TIMESLICE_MS = 1_000;

export interface MediaRecorderLike {
  ondataavailable: ((event: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  start(timeslice?: number): void;
  stop(): void;
}

export interface MediaRecorderConstructorLike {
  new (
    stream: MediaStream,
    options?: { mimeType?: string; videoBitsPerSecond?: number },
  ): MediaRecorderLike;
  isTypeSupported?(type: string): boolean;
}

export interface CameraRecording {
  /** Requested device, or the browser default when omitted. */
  start(deviceId?: string): Promise<void>;
  /**
   * Mix an audio stream (interviewer playback or the candidate microphone)
   * into the recording. Sources may arrive after `start()`; detaching never
   * stops the caller's tracks. Returns a detach function.
   */
  attachAudio(stream: MediaStream | null): () => void;
  /** Resolves with the recorded blob, or null when nothing was captured. */
  stop(): Promise<Blob | null>;
  /** Releases tracks and stops the recorder; safe to call more than once. */
  dispose(): void;
  /** The container chosen at start time, exposed for the upload helper. */
  readonly mimeType: RecordingMimeType | null;
}

export interface UploadRecordingResult {
  ok: boolean;
  status: number;
}

/**
 * Pick the first supported container. `isTypeSupported` is injectable so the
 * preference order can be tested without a browser.
 */
export function selectRecordingMimeType(
  isTypeSupported: (type: string) => boolean = defaultIsTypeSupported,
): string | null {
  for (const type of MIME_CANDIDATES) {
    try {
      if (isTypeSupported(type)) return type;
    } catch {
      // A throwing capability probe is treated as "unsupported".
    }
  }
  return null;
}

function defaultIsTypeSupported(type: string): boolean {
  if (typeof MediaRecorder === "undefined") return false;
  return MediaRecorder.isTypeSupported(type);
}

export interface CreateCameraRecordingOptions {
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  MediaRecorderImpl?: MediaRecorderConstructorLike;
  /** Test seam; defaults to a Web Audio mixer for the interview's audio. */
  createMixer?: () => RecordingMixer | null;
}

export function createCameraRecording(
  options: CreateCameraRecordingOptions = {},
): CameraRecording {
  let stream: MediaStream | null = null;
  let recorder: MediaRecorderLike | null = null;
  let chunks: Blob[] = [];
  let mimeType: RecordingMimeType | null = null;
  let starting: Promise<void> | null = null;
  let autoStopTimer: ReturnType<typeof setTimeout> | null = null;
  let requestStop: (() => void) | null = null;  let stopped: Promise<Blob | null> | null = null;
  let disposed = false;
  let mixer: RecordingMixer | null = null;
  let detachAudio: Array<() => void> = [];
  let pendingAudio: MediaStream[] = [];

  function releaseTracks(): void {
    for (const detach of detachAudio) detach();
    detachAudio = [];
    pendingAudio = [];
    mixer?.dispose();
    mixer = null;
    const current = stream;
    stream = null;
    current?.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch {
        // A track that is already ended must not break cleanup.
      }
    });
  }

  function attachToMixer(source: MediaStream): () => void {
    if (!mixer) {
      pendingAudio.push(source);
      return () => {
        pendingAudio = pendingAudio.filter((entry) => entry !== source);
      };
    }
    const detach = mixer.attach(source);
    let active = true;
    const tracked = () => {
      if (!active) return;
      active = false;
      detach();
    };
    detachAudio.push(tracked);
    return tracked;
  }

  function resolveConstructor(): MediaRecorderConstructorLike | null {
    if (options.MediaRecorderImpl) return options.MediaRecorderImpl;
    if (typeof MediaRecorder === "undefined") return null;
    return MediaRecorder as unknown as MediaRecorderConstructorLike;
  }

  async function begin(deviceId?: string): Promise<void> {
    const request =
      options.getUserMedia ??
      ((constraints: MediaStreamConstraints) =>
        navigator.mediaDevices.getUserMedia(constraints));

    try {
      stream = await request({
        video: deviceId
          ? { deviceId: { exact: deviceId }, ...RECORDING_SIZE }
          : RECORDING_SIZE,
        audio: false,
      });
      if (disposed) {
        releaseTracks();
        return;
      }

      // The recorder gets one stable audio track from the mixer; interviewer
      // playback and the microphone attach to that mix as they become
      // available, including after a mute/unmute.
      mixer = (options.createMixer ?? createRecordingMixer)();
      const waiting = pendingAudio;
      pendingAudio = [];
      for (const source of waiting) attachToMixer(source);
      for (const track of mixer?.stream.getAudioTracks() ?? []) {
        try {
          stream.addTrack(track);
        } catch {
          // A stream that refuses the extra track still records video.
        }
      }
      const recorded = stream;

      const Recorder = resolveConstructor();
      if (!Recorder) {
        releaseTracks();
        throw new Error("MediaRecorder is not available in this browser.");
      }

      const selected = selectRecordingMimeType((type) =>
        Recorder.isTypeSupported ? Recorder.isTypeSupported(type) : true,
      );
      mimeType = normalizeRecordingMimeType(selected);

      const created = new Recorder(recorded, {
        ...(selected ? { mimeType: selected } : {}),
        videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
      });
      created.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder = created;
      created.start(RECORDER_TIMESLICE_MS);
      autoStopTimer = setTimeout(() => requestStop?.(), MAX_RECORDING_MS);
    } catch (error) {
      recorder = null;
      releaseTracks();
      throw error;
    }
  }

  function clearAutoStop(): void {
    if (autoStopTimer !== null) {
      clearTimeout(autoStopTimer);
      autoStopTimer = null;
    }
  }

  function finalizeStop(): Promise<Blob | null> {
    const current = recorder;
    if (!current) {
      clearAutoStop();
      releaseTracks();
      return Promise.resolve(null);
    }

    return new Promise<Blob | null>((resolve) => {
      current.onstop = () => {
        clearAutoStop();
        const data = chunks;
        chunks = [];
        recorder = null;
        releaseTracks();
        if (data.length === 0) {
          resolve(null);
          return;
        }
        resolve(
          new Blob(data, {
            type: mimeType ? `video/${mimeType === "video/mp4" ? "mp4" : "webm"}` : "video/webm",
          }),
        );
      };
      try {
        current.stop();
      } catch {
        clearAutoStop();
        chunks = [];
        recorder = null;
        releaseTracks();
        resolve(null);
      }
    });
  }

  const api: CameraRecording = {
    get mimeType() {
      return mimeType;
    },
    attachAudio(source: MediaStream | null) {
      if (!source || disposed || stopped) return () => undefined;
      return attachToMixer(source);
    },
    async start(deviceId?: string) {
      if (disposed || starting || stopped || recorder) return;
      starting = begin(deviceId).finally(() => {
        starting = null;
      });
      await starting;
    },

    stop() {
      if (!stopped) {
        stopped = (starting ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => finalizeStop());
      }
      return stopped;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      clearAutoStop();
      if (!stopped) {
        const current = recorder;
        recorder = null;
        if (current) {
          try {
            current.onstop = null;
            current.stop();
          } catch {
            // Stopping an already-stopped recorder is a no-op.
          }
        }
        chunks = [];
        stopped = Promise.resolve(null);
      }
      releaseTracks();
    },
  };

  requestStop = () => {
    void api.stop();
  };
  return api;
}

export interface UploadRecordingOptions {
  fetchImpl?: typeof fetch;
  mimeType?: string | null;
  consentedAt?: string | Date;
  consentVersion?: string;
  timeoutMs?: number;
}

/**
 * POST the recording as multipart form data. Never throws: failures are
 * surfaced as `{ ok: false }` so the interview can carry on silently.
 */
export async function uploadRecording(
  sessionId: string,
  blob: Blob,
  options: UploadRecordingOptions = {},
): Promise<UploadRecordingResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 60_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const consentedAtDate =
    options.consentedAt instanceof Date
      ? options.consentedAt
      : new Date(options.consentedAt ?? Date.now());
  const consentedAt = consentedAtDate.toISOString();
  const consentVersion = options.consentVersion ?? RECORDING_CONSENT_VERSION;
  const baseType =
    normalizeRecordingMimeType(options.mimeType) ??
    normalizeRecordingMimeType(blob.type) ??
    "video/webm";
  const basePath = `/api/v1/interviews/${encodeURIComponent(sessionId)}/recording`;

  try {
    // Preferred: ask for a short-lived bucket URL and upload directly, so the
    // file never passes through a serverless function with its payload limit.
    const ticket = await fetchImpl(`${basePath}/ticket`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ mimeType: baseType, consentedAt, consentVersion }),
      signal: controller.signal,
    });
    if (ticket.ok) {
      const grant = (await ticket.json()) as {
        uploadUrl?: string;
        uploadMethod?: string;
        uploadHeaders?: Record<string, string>;
        storageKey?: string;
        mimeType?: string;
      };
      if (grant.uploadUrl && grant.storageKey) {
        // The Neon presign response lists headers that were signed into the
        // URL; they must be sent verbatim or the bucket rejects the request.
        const putHeaders = new Headers(grant.uploadHeaders ?? {});
        if (!putHeaders.has("content-type")) {
          putHeaders.set("content-type", grant.mimeType ?? baseType);
        }
        const put = await fetchImpl(grant.uploadUrl, {
          method: grant.uploadMethod || "PUT",
          headers: putHeaders,
          body: blob,
          signal: controller.signal,
        });
        if (put.ok) {
          const confirm = await fetchImpl(`${basePath}/confirm`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify({
              storageKey: grant.storageKey,
              mimeType: grant.mimeType ?? baseType,
              consentedAt,
              consentVersion,
            }),
            signal: controller.signal,
          });
          return { ok: confirm.ok, status: confirm.status };
        }
        // The bucket refused the signed URL (this endpoint currently answers
        // 403 even for a valid SigV4 presign), so fall through to the
        // single-request upload instead of losing the recording.
      }
    }

    // Fallback: no bucket presigner (local volume storage) or a rejected
    // ticket - send the file in one request as before.
    const form = new FormData();
    form.set(
      "file",
      blob,
      baseType === "video/mp4" ? "recording.mp4" : "recording.webm",
    );
    form.set("mimeType", baseType);
    form.set("consentedAt", consentedAt);
    form.set("consentVersion", consentVersion);

    const response = await fetchImpl(basePath, {
      method: "POST",
      body: form,
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    return { ok: response.ok, status: response.status };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

export interface InterviewRecordingOptions {
  sessionId: string;
  consentedAt: string;
  consentVersion?: string;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  MediaRecorderImpl?: MediaRecorderConstructorLike;
  createMixer?: () => RecordingMixer | null;
  fetchImpl?: typeof fetch;
  onActiveChange?: (active: boolean) => void;
}

/**
 * Room-facing wrapper: starts at most one recorder, uploads the blob at most
 * once, and never throws. All failures leave the interview untouched.
 */
export function createInterviewRecording(options: InterviewRecordingOptions): {
  start(deviceId?: string): Promise<void>;
  attachAudio(stream: MediaStream | null): () => void;
  stopAndUpload(): Promise<void>;
  dispose(): void;
} {
  const camera = createCameraRecording({
    getUserMedia: options.getUserMedia,
    MediaRecorderImpl: options.MediaRecorderImpl,
    createMixer: options.createMixer,
  });
  let started = false;
  let upload: Promise<void> | null = null;

  return {
    attachAudio(stream: MediaStream | null) {
      return camera.attachAudio(stream);
    },

    async start(deviceId?: string) {
      if (started) return;
      started = true;
      try {
        await camera.start(deviceId);
        options.onActiveChange?.(true);
      } catch {
        options.onActiveChange?.(false);
      }
    },

    stopAndUpload() {
      if (upload) return upload;
      upload = (async () => {
        const blob = await camera.stop().catch(() => null);
        options.onActiveChange?.(false);
        if (!blob || blob.size === 0) return;
        await uploadRecording(options.sessionId, blob, {
          fetchImpl: options.fetchImpl,
          mimeType: camera.mimeType,
          consentedAt: options.consentedAt,
          consentVersion: options.consentVersion,
        });
      })().catch(() => undefined);
      return upload;
    },

    dispose() {
      camera.dispose();
    },
  };
}
