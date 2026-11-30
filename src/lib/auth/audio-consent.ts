/**
 * Candidate-facing audio-processing acknowledgement (owner decision
 * 2026-11-30). The notice is shown in a modal on sign-up; checking the box is
 * required for candidate accounts and is validated on the server. Keep both
 * pieces in one client-safe module so the UI and the action can never drift.
 */

export const AUDIO_PROCESSING_NOTICE_VERSION = "2026-11-30-v2";

export const AUDIO_PROCESSING_NOTICE: readonly string[] = [
  "AIMIS mock interviews use your voice. When you speak, your audio is sent to AI providers for speech-to-text transcription and for generating spoken interviewer feedback (text-to-speech). A Google AI service also listens briefly to detect when you have finished speaking, so the interviewer responds at the right time.",
  "Your audio is used to run the interview and to produce your transcript and feedback. AIMIS does not use camera or recording media as AI input.",
  "Typed answers remain available where the room supports them, but voice interviews cannot run without this audio processing. The acknowledgement is recorded with a timestamp and notice version when you create a candidate account.",
];

export const AUDIO_CONSENT_REQUIRED_MESSAGE =
  "You must read and acknowledge the audio processing notice to create a candidate account.";
