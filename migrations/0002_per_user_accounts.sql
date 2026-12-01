-- Multi-user: every linked Gmail account belongs to one signed-in user (user_email).
-- The same Gmail may be linked by several users, each with its own token.
-- No production data existed before this migration, so the old table is dropped.
DROP TABLE IF EXISTS accounts;
CREATE TABLE accounts (
  user_email TEXT NOT NULL,               -- signed-in user (lowercase), from ALLOWED_EMAILS
  email TEXT NOT NULL,                    -- linked Gmail address (lowercase)
  refresh_token_enc TEXT NOT NULL,
  access_token_enc TEXT,
  access_token_expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'needs_relink'
  linked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_email, email)
);
CREATE INDEX accounts_by_email ON accounts (email);
DELETE FROM link_tokens;
