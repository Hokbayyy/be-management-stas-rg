-- Only explicit FEEDBACK answers submitted after this migration enter moderation.
CREATE TABLE IF NOT EXISTS lab_survey_feedback (
  id UUID PRIMARY KEY,
  answer_id VARCHAR(64) NOT NULL UNIQUE REFERENCES lab_survey_answers(id) ON DELETE CASCADE,
  allow_name BOOLEAN NOT NULL DEFAULT FALSE,
  show_name BOOLEAN NOT NULL DEFAULT FALSE,
  visibility VARCHAR(12) NOT NULL DEFAULT 'PENDING'
    CHECK (visibility IN ('PENDING', 'PUBLISHED', 'HIDDEN')),
  reply TEXT CHECK (length(reply) BETWEEN 1 AND 5000),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  moderated_at TIMESTAMPTZ,
  moderated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  CHECK (NOT show_name OR (allow_name AND visibility = 'PUBLISHED'))
);

CREATE INDEX IF NOT EXISTS idx_survey_feedback_visibility_created
  ON lab_survey_feedback (visibility, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_survey_feedback_moderation
  ON lab_survey_feedback ((visibility = 'PENDING') DESC, created_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_survey_submission_author
  ON lab_survey_submissions (user_id, survey_id);
