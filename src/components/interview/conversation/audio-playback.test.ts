import { describe, expect, it, vi } from "vitest";
import type { RealtimeRoom } from "@/lib/interview/conversation/adapters/realtime";
import { playbackNoticeCopy, resumeAudioPlayback } from "./audio-playback";

describe("blocked audio playback notice", () => {
  it("shows the same copy for the interview and planner while blocked", () => {
    expect(playbackNoticeCopy(false)).toBeNull();
    expect(playbackNoticeCopy(true)).toEqual({
      message:
        "Your browser blocked the interviewer audio. Play it to hear the interview.",
      actionLabel: "Play interviewer audio",
    });
  });

  it("resumes through the room port and tolerates a refused click", async () => {
    const startAudio = vi.fn(async () => undefined);
    const room = { startAudio } as unknown as RealtimeRoom;

    await resumeAudioPlayback(room);

    expect(startAudio).toHaveBeenCalledTimes(1);

    // A refused resume must not throw out of the click handler; the notice
    // stays visible and a later click retries.
    const refused = vi.fn(async () => {
      throw new Error("playback blocked");
    });
    await expect(
      resumeAudioPlayback({ startAudio: refused } as unknown as RealtimeRoom),
    ).resolves.toBeUndefined();
    expect(refused).toHaveBeenCalledTimes(1);

    // Both surfaces are silent when there is no realtime room (composed).
    await expect(resumeAudioPlayback(null)).resolves.toBeUndefined();
  });
});
