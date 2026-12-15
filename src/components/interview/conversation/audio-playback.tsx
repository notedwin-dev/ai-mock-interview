"use client";

import { useCallback, useReducer, useSyncExternalStore } from "react";
import {
  REALTIME_ROOM_EVENT,
  type RealtimeRoom,
  type RealtimeRoomListener,
} from "@/lib/interview/conversation/adapters/realtime";

export interface AudioPlaybackNoticeCopy {
  message: string;
  actionLabel: string;
}

/**
 * Copy for the blocked-autoplay notice, or null when audio is playing.
 *
 * A browser may refuse to autoplay the remote track. LiveKit reports that
 * through `AudioPlaybackStatusChanged` instead of failing the attachment, so
 * the room stays connected and only a user click can resume playback. Both
 * realtime surfaces (interview and planner) show this same notice.
 */
export function playbackNoticeCopy(
  blocked: boolean,
): AudioPlaybackNoticeCopy | null {
  if (!blocked) return null;
  return {
    message:
      "Your browser blocked the interviewer audio. Play it to hear the interview.",
    actionLabel: "Play interviewer audio",
  };
}

/**
 * Resume playback through the room port. A refused resume is swallowed here so
 * the notice stays visible and the next click can retry; the caller re-reads the
 * room's blocked flag afterwards.
 */
export async function resumeAudioPlayback(
  realtimeRoom: RealtimeRoom | null,
): Promise<void> {
  if (realtimeRoom === null) return;
  try {
    await realtimeRoom.startAudio();
  } catch {
    // A refused resume keeps the notice visible; the next click retries.
  }
}

/**
 * Mirror the room's blocked-playback state into page state.
 *
 * The flag is read from the port after each event (and after the click) so the
 * notice disappears as soon as playback actually resumes.
 */
export function useAudioPlaybackControl(realtimeRoom: RealtimeRoom | null): {
  blocked: boolean;
  startAudio: () => Promise<void>;
} {
  // The room is the external store: subscribe to its playback event and read
  // the flag directly instead of mirroring it into effect state.
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (realtimeRoom === null) return () => undefined;
      const listener: RealtimeRoomListener = () => {
        onStoreChange();
      };
      realtimeRoom.on(REALTIME_ROOM_EVENT.audioPlaybackChanged, listener);
      return () => {
        realtimeRoom.off(REALTIME_ROOM_EVENT.audioPlaybackChanged, listener);
      };
    },
    [realtimeRoom],
  );
  const blocked = useSyncExternalStore(
    subscribe,
    () => realtimeRoom?.audioPlaybackBlocked ?? false,
    () => false,
  );
  // A resume normally emits the event, but re-rendering after the port call
  // keeps the notice correct even if the provider reports asynchronously.
  const [, bump] = useReducer((count: number) => count + 1, 0);

  const startAudio = useCallback(async () => {
    await resumeAudioPlayback(realtimeRoom);
    bump();
  }, [realtimeRoom]);

  return { blocked, startAudio };
}

/** Shared blocked-autoplay notice used by both realtime surfaces. */
export function AudioPlaybackNotice({
  blocked,
  onStartAudio,
}: {
  blocked: boolean;
  onStartAudio: () => Promise<void>;
}) {
  const copy = playbackNoticeCopy(blocked);
  if (copy === null) return null;
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-400/40 bg-surface px-5 py-3 text-sm text-ink"
    >
      <span>{copy.message}</span>
      <button
        type="button"
        onClick={() => void onStartAudio()}
        className="btn-ghost"
      >
        {copy.actionLabel}
      </button>
    </div>
  );
}
