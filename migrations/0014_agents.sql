-- postlite migration 14: video agents. An agent is a standing brief (what the channel is about, who it is
-- for, how often to post, which channels). Each run asks Claude for a short video plan, renders it to an
-- MP4 (Node + ffmpeg with libass), and creates a post that waits for review (or publishes on its own when
-- the agent is set to). Reviewers decide from the web UI, the API, or a one-tap link that works without
-- signing in. Workspace-scoped.
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  brief TEXT NOT NULL,                     -- topic, audience, voice, things to avoid
  targets TEXT NOT NULL DEFAULT '[]',      -- account ids to post to
  per_week INTEGER NOT NULL DEFAULT 3,     -- videos per week (1..21)
  review TEXT NOT NULL DEFAULT 'required', -- required | auto_after | none
  auto_after_hours INTEGER,                -- review = auto_after: approve on its own after this many hours
  style TEXT NOT NULL DEFAULT '{}',        -- {palette?: [hex], font?}
  research INTEGER NOT NULL DEFAULT 0,     -- let Claude search the web while planning
  monthly_budget_usd REAL NOT NULL DEFAULT 10,
  status TEXT NOT NULL DEFAULT 'active',   -- active | paused
  next_run_at INTEGER,
  last_error TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX agents_ws ON agents(workspace_id, status);
CREATE INDEX agents_due ON agents(status, next_run_at);

CREATE TABLE agent_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  state TEXT NOT NULL,                     -- planning | rendering | review | approved | rejected | failed
  revision INTEGER NOT NULL DEFAULT 0,     -- how many times a reviewer asked for changes
  feedback TEXT,                           -- the latest "request changes" note
  plan TEXT,                               -- JSON video plan from Claude
  media_id TEXT,
  group_id TEXT,                           -- the post created for review
  review_expires_at INTEGER,               -- one-tap review links (HMAC-signed, never stored) stop working after this
  decided_by TEXT,
  decided_at INTEGER,
  error TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  claimed_until INTEGER,                   -- a worker is processing this run until then
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX agent_runs_agent ON agent_runs(workspace_id, agent_id, created_at);
CREATE INDEX agent_runs_state ON agent_runs(state, updated_at);
