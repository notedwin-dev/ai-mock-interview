-- Primary questions generated when the candidate confirms the interview
-- details. The room asks these in order and never invents a replacement
-- primary question on demand (FR-INTERVIEW-002/007).
CREATE TABLE "interview_planned_question" (
    "planned_question_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "session_id" UUID NOT NULL,
    "question_number" INTEGER NOT NULL,
    "question_text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "interview_planned_question_pkey" PRIMARY KEY ("planned_question_id")
);

CREATE UNIQUE INDEX "interview_planned_question_session_id_question_number_key"
    ON "interview_planned_question"("session_id", "question_number");

ALTER TABLE "interview_planned_question"
    ADD CONSTRAINT "interview_planned_question_session_id_fkey"
    FOREIGN KEY ("session_id") REFERENCES "interview_session"("session_id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "interview_planned_question"
    ADD CONSTRAINT "interview_planned_question_number_chk"
    CHECK ("question_number" > 0);

ALTER TABLE "interview_planned_question"
    ADD CONSTRAINT "interview_planned_question_text_chk"
    CHECK (length(btrim("question_text")) > 0);
