-- GitHub App manifest-flow states: GET /v1/github/install/new issues each one, and
-- GET /v1/github/installed accepts it once, within 600 s (apps/dispatcher/src/install-state.ts).
CREATE TABLE github_install_states (
  state TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);
