-- Control-plane tables: who may call the gateway, and under which rules.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS teams (
  id              text PRIMARY KEY,
  name            text NOT NULL UNIQUE,
  policy          text NOT NULL DEFAULT 'cheapest' CHECK (policy IN ('cheapest','fastest','best')),
  budget_inr      numeric NOT NULL DEFAULT 100,        -- per calendar month
  token_budget    bigint  NOT NULL DEFAULT 2000000,    -- per calendar month
  blocked_topics  text[]  NOT NULL DEFAULT '{}',
  cache_enabled   boolean NOT NULL DEFAULT true,
  cache_threshold real    NOT NULL DEFAULT 0.80,
  cache_ttl_s     integer NOT NULL DEFAULT 3600,
  shadow_model    text,                                -- candidate model for shadow traffic
  shadow_pct      integer NOT NULL DEFAULT 0 CHECK (shadow_pct BETWEEN 0 AND 100),
  experiment      jsonb,                               -- {name, variants:[{name, weight, model?, promptVersion?}]}
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id         text PRIMARY KEY,
  team_id    text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  name       text NOT NULL DEFAULT 'default',
  key_hash   text NOT NULL UNIQUE,                     -- sha256; the key itself is shown once and never stored
  prefix     text NOT NULL,
  rpm        integer NOT NULL DEFAULT 60,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A named route is a model alias ("support-chat") with its own policy.
CREATE TABLE IF NOT EXISTS routes (
  name       text PRIMARY KEY,
  policy     text NOT NULL CHECK (policy IN ('cheapest','fastest','best')),
  models     text[] NOT NULL DEFAULT '{}',             -- empty = every model may be used
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Prompt registry. Versions are immutable; "promote" only moves production_version.
CREATE TABLE IF NOT EXISTS prompts (
  name               text PRIMARY KEY,
  description        text NOT NULL DEFAULT '',
  production_version integer
);
CREATE TABLE IF NOT EXISTS prompt_versions (
  prompt_name text NOT NULL REFERENCES prompts(name) ON DELETE CASCADE,
  version     integer NOT NULL,
  template    text NOT NULL,                           -- system prompt with {{variables}}
  notes       text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prompt_name, version)
);
CREATE TABLE IF NOT EXISTS prompt_promotions (
  id bigserial PRIMARY KEY, prompt_name text NOT NULL, from_version integer, to_version integer NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

-- Evals.
CREATE TABLE IF NOT EXISTS datasets (
  name  text PRIMARY KEY,
  cases jsonb NOT NULL                                 -- [{input, variables?, expected, grader}]
);
CREATE TABLE IF NOT EXISTS eval_runs (
  id text PRIMARY KEY, prompt_name text NOT NULL, versions integer[] NOT NULL, models text[] NOT NULL,
  dataset text NOT NULL, status text NOT NULL DEFAULT 'queued', error text,
  created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz
);
CREATE TABLE IF NOT EXISTS eval_results (
  run_id text NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  version integer NOT NULL, model text NOT NULL, case_index integer NOT NULL,
  output text, passed boolean, error text, trace_id text,
  latency_ms integer, tokens integer, cost_micro bigint,
  PRIMARY KEY (run_id, version, model, case_index)
);

-- Observability. One row per request, written only by the trace worker.
CREATE TABLE IF NOT EXISTS traces (
  id text PRIMARY KEY, ts timestamptz NOT NULL, team_id text NOT NULL, key_id text,
  route text, policy text, requested_model text, provider text, model text,
  status integer NOT NULL, error_code text, stream boolean NOT NULL DEFAULT false,
  prompt_tokens integer NOT NULL DEFAULT 0, completion_tokens integer NOT NULL DEFAULT 0,
  cost_micro bigint NOT NULL DEFAULT 0,                -- micro-rupees: 1,000,000 = 1 rupee
  latency_ms integer NOT NULL, ttft_ms integer, provider_ms integer, overhead_ms real,
  cache text, similarity real, fallback boolean NOT NULL DEFAULT false,
  attempts jsonb NOT NULL DEFAULT '[]', guardrails jsonb NOT NULL DEFAULT '{}',
  prompt_name text, prompt_version integer, experiment text, variant text, session_id text,
  input jsonb, output text                             -- both already PII-redacted
);
CREATE INDEX IF NOT EXISTS traces_ts ON traces (ts DESC);
CREATE INDEX IF NOT EXISTS traces_team_ts ON traces (team_id, ts DESC);
CREATE INDEX IF NOT EXISTS traces_session ON traces (session_id) WHERE session_id IS NOT NULL;

-- Durable spend ledger. Redis holds the fast counters and is rebuilt from this table.
CREATE TABLE IF NOT EXISTS usage_monthly (
  team_id text NOT NULL, month text NOT NULL, cost_micro bigint NOT NULL DEFAULT 0, tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, month)
);
CREATE TABLE IF NOT EXISTS feedback (
  trace_id text PRIMARY KEY, team_id text NOT NULL, score real NOT NULL, comment text, at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS shadow_results (
  trace_id text PRIMARY KEY, team_id text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
  primary_model text, candidate_model text, primary_ms integer, candidate_ms integer,
  primary_cost_micro bigint, candidate_cost_micro bigint, similarity real, error text,
  primary_output text, candidate_output text
);

-- Semantic cache. "vector" has no fixed size because embedding models differ; rows are only
-- ever compared inside one (team, scope, embed_model) group, so sizes never mix.
CREATE TABLE IF NOT EXISTS semantic_cache (
  id bigserial PRIMARY KEY, team_id text NOT NULL, scope text NOT NULL, embed_model text NOT NULL,
  embedding vector NOT NULL, question text NOT NULL, response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS semantic_cache_lookup ON semantic_cache (team_id, scope, embed_model, expires_at);

-- The refund agent's mock shop.
CREATE TABLE IF NOT EXISTS shop_orders (
  id text PRIMARY KEY, customer_name text NOT NULL, customer_phone text NOT NULL, restaurant text NOT NULL,
  items jsonb NOT NULL, total_inr numeric NOT NULL, status text NOT NULL, placed_at timestamptz NOT NULL,
  delivered_at timestamptz, promised_at timestamptz, issue text
);
CREATE TABLE IF NOT EXISTS shop_refunds (
  id text PRIMARY KEY, order_id text NOT NULL UNIQUE REFERENCES shop_orders(id),   -- UNIQUE = one refund per order
  amount_inr numeric NOT NULL, reason text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

-- Real embeddings put paraphrases near 0.82, so the first default of 0.90 missed them. This moves teams
-- still on the old default, once: it only runs while the column default is the old one.
DO $$ BEGIN
  IF (SELECT column_default FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'teams' AND column_name = 'cache_threshold') LIKE '%0.9%' THEN
    UPDATE teams SET cache_threshold = 0.80 WHERE cache_threshold = 0.90::real;
    ALTER TABLE teams ALTER COLUMN cache_threshold SET DEFAULT 0.80;
  END IF;
END $$;
