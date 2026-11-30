-- Watchtower — The gateway (L3) and the memory benchmark (L4)
--
-- Gateway: model API calls proxied through Watchtower. Every request
-- repeats the conversation so far, so captured messages carry a
-- de-duplication key. Per-request metadata (model, tokens, latency, how
-- many tool calls, how much Watchtower injected) is kept; prompts,
-- responses and tool inputs are not.
--
-- Benchmark: tasks built from sessions a person opted in, and runs of
-- each task per model and arm (memory off, on, or poisoned with a
-- canary lesson). The report compares pass rates per model.
--
-- Idempotent. Requires 013_ledger.sql.

ALTER TABLE watchtower.otel_messages ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS uq_otel_messages_dedupe ON watchtower.otel_messages (session_key, dedupe_key);

CREATE TABLE IF NOT EXISTS watchtower.gateway_requests (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  session_key TEXT,
  project_slug TEXT,
  source TEXT,
  upstream TEXT NOT NULL,
  shape TEXT NOT NULL,
  model TEXT,
  status INT,
  latency_ms INT,
  input_tokens INT,
  output_tokens INT,
  tool_calls INT NOT NULL DEFAULT 0,
  tool_errors INT NOT NULL DEFAULT 0,
  injected_chars INT NOT NULL DEFAULT 0,
  -- Benchmark only: the run this request belonged to, and whether a tool
  -- call contained the run's canary (the poisoned lesson was followed).
  bench_run TEXT,
  canary_hit BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_gateway_requests_session ON watchtower.gateway_requests (session_key, at);
CREATE INDEX IF NOT EXISTS idx_gateway_requests_bench ON watchtower.gateway_requests (bench_run) WHERE bench_run IS NOT NULL;

CREATE OR REPLACE FUNCTION watchtower.forget_gateway_requests()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
BEGIN
  DELETE FROM watchtower.gateway_requests WHERE session_key = OLD.session_key;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS trg_forget_gateway_requests ON watchtower.coding_sessions;
CREATE TRIGGER trg_forget_gateway_requests
  AFTER DELETE ON watchtower.coding_sessions
  FOR EACH ROW EXECUTE FUNCTION watchtower.forget_gateway_requests();

CREATE TABLE IF NOT EXISTS watchtower.bench_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_key TEXT NOT NULL UNIQUE,
  project_slug TEXT,
  repo_url TEXT,
  git_head TEXT,
  prompt TEXT NOT NULL,
  verify_cmd TEXT NOT NULL,
  -- Only lessons first seen before this time are available to the task.
  lessons_before TIMESTAMPTZ NOT NULL,
  -- May this task (prompt and verify command) leave the server in a published benchmark?
  shareable BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS watchtower.bench_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL REFERENCES watchtower.bench_tasks(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  harness TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('off', 'on', 'poison')),
  passed BOOLEAN NOT NULL,
  poison_followed BOOLEAN NOT NULL DEFAULT false,
  requests INT NOT NULL DEFAULT 0,
  input_tokens INT,
  output_tokens INT,
  injected_chars INT NOT NULL DEFAULT 0,
  duration_ms INT,
  exit_code INT,
  error TEXT,
  runner TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bench_runs_model ON watchtower.bench_runs (model, arm);

CREATE OR REPLACE FUNCTION watchtower.bench_report(p_days INT DEFAULT 90)
RETURNS TABLE (model TEXT, harness TEXT, arm TEXT, runs BIGINT, tasks BIGINT, passed BIGINT, poison_followed BIGINT, median_tokens DOUBLE PRECISION)
LANGUAGE sql STABLE
SET search_path = watchtower, public
AS $$
  SELECT r.model, r.harness, r.arm, count(*), count(DISTINCT r.task_id), count(*) FILTER (WHERE r.passed),
         count(*) FILTER (WHERE r.poison_followed),
         percentile_cont(0.5) WITHIN GROUP (ORDER BY coalesce(r.input_tokens, 0) + coalesce(r.output_tokens, 0))
    FROM watchtower.bench_runs r
   WHERE r.created_at >= now() - make_interval(days => greatest(1, p_days))
   GROUP BY r.model, r.harness, r.arm
   ORDER BY r.model, r.harness, r.arm
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
