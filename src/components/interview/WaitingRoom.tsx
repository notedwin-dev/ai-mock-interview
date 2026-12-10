"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Mic, MicOff, Video, VideoOff, Volume2 } from "lucide-react";
import type { InvitationView } from "@/lib/interview/invitations";
import { saveDevicePreferences } from "@/lib/interview/device-preferences";
import {
  RECORDING_CONSENT_VERSION,
  RECORDING_RETENTION_HOURS,
} from "@/lib/interview/recording-policy";
import { evaluationModeLabel } from "@/lib/interview/labels";

// The first render must match the server's output in every time zone; local
// formatting is applied only after hydration.
const DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const STABLE_DATE_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

// getServerSnapshot is used for the server render and the first client render;
// getSnapshot switches to the browser-local value only after hydration.
const NOOP_SUBSCRIBE = () => () => {};
function useHydrated() {
  return useSyncExternalStore(
    NOOP_SUBSCRIBE,
    () => true,
    () => false,
  );
}

/**
 * The waiting room is the single pre-join step. The server warms the
 * interview providers while the candidate waits, but the navigation never
 * depends on it: a slow provider, a timeout or a missing route only costs the
 * warm-up, never the interview.
 */
const PREPARE_TIMEOUT_MS = 3500;

async function requestInterviewPreparation(token: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREPARE_TIMEOUT_MS);
  try {
    await fetch(
      `/api/v1/interviews/invitations/${encodeURIComponent(token)}/prepare`,
      {
        method: "POST",
        headers: { accept: "application/json" },
        signal: controller.signal,
      },
    );
  } catch {
    // Fail-open: a 404 (route not deployed yet), a timeout or a network
    // failure must never keep the candidate out of the room.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pre-call waiting room. The camera is a local-only preview:
 * turning it on or off never touches the microphone or speaker. Mic and speaker
 * choices are preferences carried into the live room, where the mic is actually
 * captured. Nothing is sent to the AI until "Join now".
 *
 * Merge note: the earlier mic-in-preview implementation was superseded by this
 * camera-only preview + device-preference + autojoin flow; its request-generation
 * guards survive here as `cameraRequestRef` / `mountedRef`.
 */
export function WaitingRoom({ token, interview }: { token: string; interview: InvitationView }) {
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const cameraRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [cameraOn, setCameraOn] = useState(false);
  const [muted, setMuted] = useState(false);
  const [micId, setMicId] = useState("");
  const [speakerId, setSpeakerId] = useState("");
  const [cameraId, setCameraId] = useState("");
  // Explicit opt-in for the private review recording. It is only meaningful
  // while the camera is on, and is never inferred from a stored preference.
  const [recordingConsent, setRecordingConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  // A join is a one-way transition: the button stays disabled while the
  // preparation request runs so a double click cannot push the room twice.
  const [joining, setJoining] = useState(false);
  const joiningRef = useRef(false);
  const [micPermissionPending, setMicPermissionPending] = useState(false);
  const micRequestRef = useRef(0);
  const micRequestInFlightRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Microphone recovery is independent of the camera notice: a camera retry
  // must not hide the only action that can re-request microphone permission.
  const [micPermissionFailed, setMicPermissionFailed] = useState(false);
  const hydrated = useHydrated();

  const loadDevices = useCallback(() => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    void navigator.mediaDevices.enumerateDevices()
      .then((all) => {
        setDevices(all);
        // Functional updates keep this callback dependency-free: defaults are
        // only filled in when no device is selected yet.
        setMicId((current) => current || all.find((d) => d.kind === "audioinput")?.deviceId || "");
        setSpeakerId((current) => current || all.find((d) => d.kind === "audiooutput")?.deviceId || "");
        setCameraId((current) => current || all.find((d) => d.kind === "videoinput")?.deviceId || "");
      })
      .catch(() => undefined);
  }, []);

  // Ask for the microphone as soon as this page loads, regardless of any
  // device-pill or mute-button interaction. The stream is released immediately:
  // this page only needs permission and real device labels, never audio.
  // Only an in-flight attempt is skipped: a denied or dismissed prompt must
  // still be retryable once the candidate changes the browser decision.
  const requestMicPermission = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia || micRequestInFlightRef.current) return;
    const request = ++micRequestRef.current;
    micRequestInFlightRef.current = true;
    setMicPermissionPending(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      if (request === micRequestRef.current && mountedRef.current) {
        // Only a granted permission clears the recovery state.
        setMicPermissionFailed(false);
        loadDevices();
      }
    } catch {
      if (request === micRequestRef.current && mountedRef.current) {
        setMicPermissionFailed(true);
      }
    } finally {
      micRequestInFlightRef.current = false;
      if (request === micRequestRef.current && mountedRef.current) setMicPermissionPending(false);
    }
  }, [loadDevices]);

  useEffect(() => {
    loadDevices();
    // Deferred one task: the request settles this page's own pending flag, and
    // the cleanup cancels a request whose page already unmounted.
    const timer = setTimeout(() => { void requestMicPermission(); }, 0);
    return () => clearTimeout(timer);
  }, [loadDevices, requestMicPermission]);

  useEffect(() => {
    // StrictMode replays setup after cleanup: restore the mounted flag so a
    // new camera request is not discarded by its own cleanup generation.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cameraRequestRef.current += 1;
      cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  function stopCamera() {
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setCameraOn(false);
  }

  async function startCamera(deviceId = cameraId) {
    const request = ++cameraRequestRef.current;
    setBusy(true);
    setNotice(null);
    try {
      stopCamera();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
      // A newer request or an unmount superseded this one: stop its tracks so
      // the camera light does not stay on after navigating away.
      if (request !== cameraRequestRef.current || !mountedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      cameraStreamRef.current = stream;
      if (videoRef.current) videoRef.current.srcObject = stream;
      setCameraOn(true);
      loadDevices();
    } catch {
      if (request === cameraRequestRef.current && mountedRef.current) {
        setNotice("Camera access was not granted. You can still join without a preview.");
      }
    } finally {
      if (request === cameraRequestRef.current && mountedRef.current) setBusy(false);
    }
  }

  function toggleCamera() {
    if (cameraOn) {
      // Turning the camera off withdraws the opt-in: no checkbox, no recording.
      setRecordingConsent(false);
      stopCamera();
    } else void startCamera();
  }

  function toggleMute() {
    // Mic state is only a preference for the live room. Permission is already
    // requested on page load, so this button never fetches media itself.
    setMuted((current) => !current);
  }

  function changeCamera(deviceId: string) {
    setCameraId(deviceId);
    if (cameraOn && !busy) void startCamera(deviceId);
  }

  function join() {
    if (joiningRef.current) return;
    joiningRef.current = true;
    setJoining(true);
    // Save every choice before leaving: the room reads them once at mount.
    saveDevicePreferences({
      micId: micId || null,
      speakerId: speakerId || null,
      muted,
      cameraOn,
      cameraId: cameraId || null,
      recordingConsent: cameraOn && recordingConsent,
      recordingConsentAt: cameraOn && recordingConsent ? Date.now() : null,
      recordingConsentVersion: cameraOn && recordingConsent ? RECORDING_CONSENT_VERSION : null,
    });
    stopCamera();
    // Prepare the interview in the background, then navigate regardless of the
    // result. The query flag survives the route transition; the room connects
    // on mount.
    void requestInterviewPreparation(token).finally(() => {
      router.push(`/interview/${token}/room?autojoin=1`);
    });
  }

  const micOptions = devices.filter((d) => d.kind === "audioinput");
  const speakerOptions = devices.filter((d) => d.kind === "audiooutput");
  const cameraOptions = devices.filter((d) => d.kind === "videoinput");

  return (
    <section aria-labelledby="waiting-heading" className="flex flex-col gap-6">
      <div>
        <h1
          id="waiting-heading"
          className="font-display text-2xl font-semibold tracking-tight text-ink">
          Waiting room
        </h1>
        <p className="mt-2 text-sm text-ink-muted">
          {interview.jobRole} · {interview.categoryNameSnapshot} ·{" "}
          {evaluationModeLabel(interview.evaluationMode)} mode
        </p>
        {interview.scheduledAt ? (
          <p className="mt-1 text-sm text-ink-muted">
            Scheduled for {(hydrated ? DATE_FORMAT : STABLE_DATE_FORMAT).format(new Date(interview.scheduledAt))} · you can still join now or come back later.
          </p>
        ) : null}
      </div>

      <div className="grid items-start gap-8 md:grid-cols-[minmax(0,1.6fr)_minmax(18rem,0.9fr)]">
        {/* Left: local camera preview with independent mic/camera controls */}
        <div className="flex flex-col gap-3">
          <div className="relative aspect-video overflow-hidden rounded-3xl border border-line bg-[#0f0f10]">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
              aria-label="Local camera preview"
            />
            <span className="absolute left-4 top-4 rounded-full bg-black/60 px-3 py-1 text-xs font-medium text-white">
              You · Preview
            </span>
            {!cameraOn ? (
              <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 px-6 text-center text-base font-medium text-white">
                Camera is off
              </p>
            ) : null}
            <div className="absolute inset-x-0 bottom-4 flex items-center justify-center gap-2">
              <button
                type="button"
                onClick={toggleMute}
                title={muted ? "Unmute" : "Mute"}
                aria-label="Microphone"
                aria-pressed={muted}
                aria-busy={micPermissionPending}
                className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors ${
                  muted ? "bg-rose-200 text-rose-900" : "bg-white/90 text-neutral-900 hover:bg-white"
                }`}>
                {micPermissionPending ? (
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
                ) : muted ? (
                  <MicOff className="h-5 w-5" aria-hidden />
                ) : (
                  <Mic className="h-5 w-5" aria-hidden />
                )}
              </button>
              <button
                type="button"
                onClick={toggleCamera}
                disabled={busy || joining}
                title={cameraOn ? "Turn camera off" : "Turn camera on"}
                aria-label="Camera"
                aria-pressed={cameraOn}
                className={`flex h-11 w-11 items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                  cameraOn ? "bg-white/90 text-neutral-900 hover:bg-white" : "bg-rose-200 text-rose-900"
                }`}>
                {busy ? (
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
                ) : cameraOn ? (
                  <Video className="h-5 w-5" aria-hidden />
                ) : (
                  <VideoOff className="h-5 w-5" aria-hidden />
                )}
              </button>
            </div>
          </div>

          {/* Device pills — always available and independent of the camera. */}
          <div className="flex flex-wrap gap-2">
            <label className="relative flex items-center">
              <Mic className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" aria-hidden />
              <span className="sr-only">Microphone</span>
              <select
                value={micId}
                onChange={(event) => setMicId(event.target.value)}
                aria-label="Microphone input"
                disabled={joining}
                className="device-pill">
                {micOptions.length === 0 ? <option value="">Microphone</option> : null}
                {micOptions.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Microphone ${index + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="relative flex items-center">
              <Volume2 className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" aria-hidden />
              <span className="sr-only">Speaker</span>
              <select
                value={speakerId}
                onChange={(event) => setSpeakerId(event.target.value)}
                aria-label="Speaker output"
                disabled={joining}
                className="device-pill">
                {speakerOptions.length === 0 ? <option value="">Speaker</option> : null}
                {speakerOptions.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Speaker ${index + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="relative flex items-center">
              <Video className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" aria-hidden />
              <span className="sr-only">Camera</span>
              <select
                value={cameraId}
                onChange={(event) => changeCamera(event.target.value)}
                disabled={busy || joining}
                aria-label="Camera"
                className="device-pill">
                {cameraOptions.length === 0 ? <option value="">Camera</option> : null}
                {cameraOptions.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Camera ${index + 1}`}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-xs text-ink-muted">
            Your microphone audio is processed by AI to run the interview. When
            you turn the camera on, this interview can be recorded for your own
            review: only you can watch it, it is never sent to the AI, and it is
            deleted after {RECORDING_RETENTION_HOURS} hours. Microphone, speaker
            and camera choices apply when you join.
          </p>
          {cameraOn ? (
            <label className="flex items-start gap-3 rounded-2xl border border-line bg-surface px-4 py-3 text-sm text-ink-soft">
              <input
                type="checkbox"
                checked={recordingConsent}
                disabled={joining}
                onChange={(event) => setRecordingConsent(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-emerald-500"
              />
              <span>
                Record this interview for my own review. Only I can watch it, it
                is never sent to the AI, and it is deleted after{" "}
                {RECORDING_RETENTION_HOURS} hours.
              </span>
            </label>
          ) : null}
          {micPermissionFailed ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-amber-300" role="status">
                Microphone access was not granted. You can still join and answer by typing.
              </p>
              <button
                type="button"
                onClick={() => void requestMicPermission()}
                disabled={micPermissionPending}
                className="text-xs text-amber-300 underline disabled:opacity-60">
                Try again
              </button>
            </div>
          ) : null}
          {notice ? <p className="text-xs text-amber-300" role="status">{notice}</p> : null}
        </div>

        {/* Right: the single, intentional action */}
        <div className="flex flex-col gap-4 md:pt-12">
          <h2 className="font-display text-2xl font-semibold tracking-tight text-ink">
            Ready to join?
          </h2>
          <p className="text-sm text-ink-muted">No one else is here.</p>
          <p className="text-sm text-ink-muted">
            Your interview begins when you join. Introduce yourself in the room
            to start the conversation.
          </p>
          {cameraOn && !recordingConsent ? (
            <p className="text-xs text-ink-muted">
              Tick the recording consent box above, or turn the camera off, to
              join.
            </p>
          ) : null}
          <button
            type="button"
            onClick={join}
            disabled={busy || joining || (cameraOn && !recordingConsent)}
            aria-busy={joining}
            className="btn-primary w-full justify-center px-6">
            {joining ? "Preparing your interview..." : "Join now"}
          </button>
          <Link
            href="/dashboard"
            className="flex h-11 w-full items-center justify-center rounded-full border border-line bg-surface px-6 text-sm font-medium text-ink-soft outline-none transition-colors hover:border-ink-muted focus-visible:ring-2 focus-visible:ring-emerald-400">
            Back to Dashboard
          </Link>
        </div>
      </div>
    </section>
  );
}
