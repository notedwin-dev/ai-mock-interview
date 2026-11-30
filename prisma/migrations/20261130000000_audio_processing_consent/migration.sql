-- Candidate acknowledgement that mock interviews process voice audio with AI
-- providers (speech-to-text and text-to-speech). Stored with the notice version
-- so a later notice change can require a fresh acknowledgement.
ALTER TABLE "user_account"
  ADD COLUMN "audio_processing_consent_at" TIMESTAMPTZ(6),
  ADD COLUMN "audio_processing_notice_version" VARCHAR(20);
