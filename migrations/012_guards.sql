-- Watchtower — Guards: enforcement through hooks
--
-- A guard is an owner-approved, signed rule that a PreToolUse-style hook
-- can enforce (deny, or ask the human). The signature is made with a key
-- the database does not hold (src/brain/guards.ts), so a guard edited here
-- directly is logged but never enforced. Every decision a guard takes part
-- in is logged, append-only; forgetting a session forgets its entries.
--
-- Idempotent. Requires 011_team.sql.

CREATE TABLE IF NOT EXISTS watchtower.guards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_slug TEXT,
  tool TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN ('command', 'path', 'any')),
  match TEXT NOT NULL CHECK (match IN ('prefix', 'glob', 'contains', 'regex')),
  pattern TEXT NOT NULL CHECK (length(pattern) BETWEEN 2 AND 200),
  mode TEXT NOT NULL DEFAULT 'observe' CHECK (mode IN ('observe', 'ask', 'deny')),
  reason TEXT NOT NULL,
  lesson_id UUID REFERENCES watchtower.lessons(id) ON DELETE SET NULL,
  created_by TEXT NOT NULL DEFAULT 'owner',
  signature TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_guards_live ON watchtower.guards (project_slug) WHERE disabled_at IS NULL;

DROP TRIGGER IF EXISTS trg_guards_updated_at ON watchtower.guards;
CREATE TRIGGER trg_guards_updated_at
  BEFORE UPDATE ON watchtower.guards
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

CREATE TABLE IF NOT EXISTS watchtower.guard_events (
  id BIGSERIAL PRIMARY KEY,
  guard_id UUID NOT NULL,
  effect TEXT NOT NULL CHECK (effect IN ('blocked', 'asked', 'observed', 'unsigned', 'bypassed')),
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'ask', 'deny')),
  session_key TEXT,
  project_slug TEXT,
  tool TEXT,
  input_excerpt TEXT,
  model TEXT,
  harness TEXT,
  member_id UUID,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_guard_events_guard ON watchtower.guard_events (guard_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_guard_events_session ON watchtower.guard_events (session_key);

CREATE OR REPLACE FUNCTION watchtower.guard_events_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'watchtower.guard_events is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_guard_events_append_only ON watchtower.guard_events;
CREATE TRIGGER trg_guard_events_append_only
  BEFORE UPDATE ON watchtower.guard_events
  FOR EACH ROW EXECUTE FUNCTION watchtower.guard_events_append_only();

CREATE OR REPLACE FUNCTION watchtower.forget_guard_events()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
BEGIN
  DELETE FROM watchtower.guard_events WHERE session_key = OLD.session_key;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS trg_forget_guard_events ON watchtower.coding_sessions;
CREATE TRIGGER trg_forget_guard_events
  AFTER DELETE ON watchtower.coding_sessions
  FOR EACH ROW EXECUTE FUNCTION watchtower.forget_guard_events();

-- Per guard: how often it fired, and how, over a window.
CREATE OR REPLACE FUNCTION watchtower.guard_report(p_days INT DEFAULT 30)
RETURNS TABLE (guard_id UUID, effect TEXT, n BIGINT, sessions BIGINT, last_at TIMESTAMPTZ)
LANGUAGE sql STABLE
SET search_path = watchtower, public
AS $$
  SELECT guard_id, effect, count(*), count(DISTINCT session_key), max(at)
    FROM watchtower.guard_events
   WHERE at >= now() - make_interval(days => greatest(1, p_days))
   GROUP BY guard_id, effect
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
