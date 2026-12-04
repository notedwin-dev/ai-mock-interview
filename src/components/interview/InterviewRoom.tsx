"use client";

import type { InvitationView } from "@/lib/interview/invitations";
import { VoiceRoomShell } from "@/components/interview/VoiceRoomShell";
import { useComposedInterview } from "@/components/interview/interview-room/use-composed-interview";
import { useRealtimeInterview } from "@/components/interview/interview-room/use-realtime-interview";

/**
 * Live interview room. One shared shell, one runtime-specific adapter:
 * composed (custom ASR/LLM/TTS over the token API) or realtime (LiveKit).
 * Exactly one runtime UI is rendered per session.
 */
export function InterviewRoom({
  token,
  interview,
  autoJoin = false,
}: {
  token: string;
  interview: InvitationView;
  autoJoin?: boolean;
}) {
  if (interview.runtimeMode === "preset_realtime") {
    return (
      <RealtimeInterview
        token={token}
        interview={interview}
        autoJoin={autoJoin}
      />
    );
  }
  return <ComposedInterview token={token} interview={interview} />;
}

function ComposedInterview({ token, interview }: { token: string; interview: InvitationView }) {
  return <VoiceRoomShell {...useComposedInterview({ token, interview })} />;
}

function RealtimeInterview({
  token,
  interview,
  autoJoin,
}: {
  token: string;
  interview: InvitationView;
  autoJoin: boolean;
}) {
  return (
    <VoiceRoomShell
      {...useRealtimeInterview({
        token,
        sessionId: interview.sessionId,
        jobRole: interview.jobRole,
        autoJoin,
      })}
    />
  );
}
