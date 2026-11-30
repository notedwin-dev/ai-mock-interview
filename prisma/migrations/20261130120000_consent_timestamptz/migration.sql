-- Correct databases that already applied 20261130000000_audio_processing_consent:
-- the column was created as TIMESTAMP(3) there while schema.prisma declares
-- @db.Timestamptz(6). Fresh databases already get TIMESTAMPTZ(6) from the
-- amended original migration; this ALTER is a safe no-op for them. Values were
-- written as UTC instants, so interpret the old wall-clock values as UTC.
ALTER TABLE "user_account"
  ALTER COLUMN "audio_processing_consent_at" TYPE TIMESTAMPTZ(6)
  USING "audio_processing_consent_at" AT TIME ZONE 'UTC';
