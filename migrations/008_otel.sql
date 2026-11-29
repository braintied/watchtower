-- Watchtower — OpenTelemetry receiver storage
--
-- Messages reconstructed from agent telemetry (POST /v1/logs, /v1/traces).
-- Only role, redacted text, tool name, model and time are kept: identity
-- attributes the emitters attach (user.email, account ids, host names)
-- are never stored. A session's rows are replayed through the normal
-- session ingest, unless a richer capture (hook, disk adapter) already
-- owns that session.
--
-- Idempotent. Requires 007_memory_tool.sql.

CREATE TABLE IF NOT EXISTS watchtower.otel_messages (
  id BIGSERIAL PRIMARY KEY,
  session_key TEXT NOT NULL,
  source TEXT NOT NULL,
  project_slug TEXT,
  model TEXT,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'tool_error', 'meta')),
  content TEXT NOT NULL,
  tool_name TEXT,
  at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_otel_messages_session ON watchtower.otel_messages (session_key, at, id);
CREATE INDEX IF NOT EXISTS idx_otel_messages_created ON watchtower.otel_messages (created_at);

-- Forgetting or pruning a session forgets its telemetry too.
CREATE OR REPLACE FUNCTION watchtower.forget_otel_messages()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
BEGIN
  DELETE FROM watchtower.otel_messages WHERE session_key = OLD.session_key;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS trg_forget_otel_messages ON watchtower.coding_sessions;
CREATE TRIGGER trg_forget_otel_messages
  AFTER DELETE ON watchtower.coding_sessions
  FOR EACH ROW EXECUTE FUNCTION watchtower.forget_otel_messages();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
