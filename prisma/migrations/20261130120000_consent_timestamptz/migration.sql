-- Correct databases that already applied 20261130000000_audio_processing_consent:
-- that migration adds the column as TIMESTAMP(3) while schema.prisma declares
-- @db.Timestamptz(6). This forward migration converts it; the original file is
-- never edited because Prisma records a checksum per applied migration.
-- Values were written as UTC instants, so interpret the old wall-clock values as UTC.
ALTER TABLE "user_account"
  ALTER COLUMN "audio_processing_consent_at" TYPE TIMESTAMPTZ(6)
  USING "audio_processing_consent_at" AT TIME ZONE 'UTC';
