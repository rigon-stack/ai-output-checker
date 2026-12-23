-- For "Don't save my text", the deletion after 90 days and the feedback form. Safe to run again. It runs before the
-- deploy, so the code that is live then must keep working: its INSERT gives a valid row whose text is saved.

-- text_saved = false: the visitor asked us not to keep the text. Then there is no text at all.
ALTER TABLE checks ALTER COLUMN text DROP NOT NULL;
ALTER TABLE checks ADD COLUMN IF NOT EXISTS text_saved BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_text_only_if_saved;
ALTER TABLE checks ADD CONSTRAINT checks_text_only_if_saved CHECK ((text IS NULL) = (NOT text_saved));

-- Such a row can't hold a reason or words either, whatever the code does: they can quote the text.
ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_no_words_if_not_saved;
ALTER TABLE checks ADD CONSTRAINT checks_no_words_if_not_saved CHECK (
  text_saved OR (
    reasons = '[]'::jsonb
    AND NOT coalesce(jsonb_path_exists(broken, '$[*] ? (@.reason != null || @.words != null)'), false)
  )
);

-- The daily count runs on every read of a check, and the cleanup looks for rows older than 90 days.
CREATE INDEX IF NOT EXISTS checks_created_at ON checks (created_at);
CREATE INDEX IF NOT EXISTS quarantine_created_at ON quarantine (created_at);

-- What visitors write to us. notified_at is set once a notice about the message is out.
CREATE TABLE IF NOT EXISTS feedback (
  id          BIGSERIAL PRIMARY KEY,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  topic       TEXT CHECK (topic IN ('wrong_answer', 'idea', 'saving', 'other')),
  message     TEXT        NOT NULL,
  email       TEXT,
  notified_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS feedback_created_at ON feedback (created_at);
