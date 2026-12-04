"use client";

import type { RuntimeMode } from "@/lib/providers/config";
import { VoiceRoomShell } from "@/components/interview/VoiceRoomShell";
import { useComposedPlanner } from "@/components/interview/planner/use-composed-planner";
import { useRealtimePlanner } from "@/components/interview/planner/use-realtime-planner";

/**
 * Voice-first interview planning room. One shared shell, one runtime-specific
 * adapter: composed (custom ASR/LLM/TTS) or realtime (LiveKit + Gemini Live).
 */
export function PlannerRoom({ mode }: { mode: RuntimeMode }) {
  return mode === "custom" ? <ComposedPlanner /> : <RealtimePlanner />;
}

function ComposedPlanner() {
  return <VoiceRoomShell {...useComposedPlanner()} />;
}

function RealtimePlanner() {
  return <VoiceRoomShell {...useRealtimePlanner()} />;
}
