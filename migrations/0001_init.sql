-- Linked Gmail accounts. Tokens are AES-GCM encrypted with a key derived from APP_SECRET.
CREATE TABLE accounts (
  email TEXT PRIMARY KEY,                 -- lowercase Gmail address
  refresh_token_enc TEXT NOT NULL,
  access_token_enc TEXT,
  access_token_expires_at INTEGER,        -- unix seconds
  status TEXT NOT NULL DEFAULT 'active',  -- 'active' | 'needs_relink'
  linked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One-time tokens behind the consent link that the link_account tool returns,
-- and the OAuth state of a link flow in progress. Only SHA-256 hashes are stored.
CREATE TABLE link_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                     -- 'link' | 'state'
  data TEXT,                              -- JSON (encrypted for 'state')
  expires_at INTEGER NOT NULL
);
