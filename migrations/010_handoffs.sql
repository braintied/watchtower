-- Watchtower — Multi-agent handoffs and attribution
--
-- One record per task (never a shared page), an append-only coordination
-- log of every change, and atomic claims so two agents do not pick up the
-- same work. Lessons record which agent and model first wrote them.
--
-- Idempotent. Requires 009_oauth.sql.

CREATE TABLE IF NOT EXISTS watchtower.handoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_slug TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'done', 'cancelled')),
  from_agent TEXT NOT NULL,
  from_model TEXT,
  from_session_key TEXT,
  to_agent TEXT,
  summary TEXT NOT NULL,
  next_steps TEXT[] NOT NULL DEFAULT '{}',
  open_questions TEXT[] NOT NULL DEFAULT '{}',
  files TEXT[] NOT NULL DEFAULT '{}',
  lesson_ids UUID[] NOT NULL DEFAULT '{}',
  claimed_by TEXT,
  claimed_session_key TEXT,
  claimed_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  outcome TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_handoffs_project_status ON watchtower.handoffs (project_slug, status, created_at DESC);

DROP TRIGGER IF EXISTS trg_handoffs_updated_at ON watchtower.handoffs;
CREATE TRIGGER trg_handoffs_updated_at
  BEFORE UPDATE ON watchtower.handoffs
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

-- Every change, in order. Rows are never edited (forgetting may delete).
CREATE TABLE IF NOT EXISTS watchtower.coordination_log (
  id BIGSERIAL PRIMARY KEY,
  project_slug TEXT,
  handoff_id UUID,
  kind TEXT NOT NULL CHECK (kind IN ('created', 'claimed', 'released', 'done', 'cancelled', 'note')),
  actor TEXT NOT NULL,
  model TEXT,
  session_key TEXT,
  text TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_coordination_log_handoff ON watchtower.coordination_log (handoff_id, id);
CREATE INDEX IF NOT EXISTS idx_coordination_log_project ON watchtower.coordination_log (project_slug, at DESC);

CREATE OR REPLACE FUNCTION watchtower.coordination_log_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'watchtower.coordination_log is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_coordination_log_append_only ON watchtower.coordination_log;
CREATE TRIGGER trg_coordination_log_append_only
  BEFORE UPDATE ON watchtower.coordination_log
  FOR EACH ROW EXECUTE FUNCTION watchtower.coordination_log_append_only();

-- Who first wrote a lesson (agent label and model), when an agent did.
ALTER TABLE watchtower.lessons ADD COLUMN IF NOT EXISTS agent_name TEXT;
ALTER TABLE watchtower.lessons ADD COLUMN IF NOT EXISTS agent_model TEXT;

-- A claim older than this may be taken over: the claimer likely died.
CREATE OR REPLACE FUNCTION watchtower.handoff_stale_after() RETURNS INTERVAL LANGUAGE sql IMMUTABLE AS $$ SELECT interval '24 hours' $$;

-- One state change and its log entry, atomically.
--   claim:   open (or a stale claim) -> claimed
--   release: claimed by this actor -> open
--   done:    open or claimed by this actor -> done (p_text is the outcome)
--   cancel:  open or claimed, by its author or claimer -> cancelled
--   note:    any open or claimed handoff -> log entry only
CREATE OR REPLACE FUNCTION watchtower.transition_handoff(
  p_id UUID,
  p_action TEXT,
  p_actor TEXT,
  p_model TEXT DEFAULT NULL,
  p_session_key TEXT DEFAULT NULL,
  p_text TEXT DEFAULT NULL
)
RETURNS watchtower.handoffs
LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
DECLARE
  h watchtower.handoffs%ROWTYPE;
  v_kind TEXT;
BEGIN
  SELECT * INTO h FROM watchtower.handoffs WHERE id = p_id FOR UPDATE;
  IF h.id IS NULL THEN RAISE EXCEPTION 'no handoff %', p_id USING ERRCODE = 'P0002'; END IF;

  IF p_action = 'claim' THEN
    IF NOT (h.status = 'open' OR (h.status = 'claimed' AND h.claimed_at < now() - watchtower.handoff_stale_after())) THEN
      RAISE EXCEPTION 'handoff is %, claimed by %', h.status, coalesce(h.claimed_by, 'nobody') USING ERRCODE = 'P0001';
    END IF;
    UPDATE watchtower.handoffs SET status = 'claimed', claimed_by = p_actor, claimed_session_key = p_session_key, claimed_at = now()
     WHERE id = p_id RETURNING * INTO h;
    v_kind := 'claimed';
  ELSIF p_action = 'release' THEN
    IF h.status <> 'claimed' OR h.claimed_by IS DISTINCT FROM p_actor THEN
      RAISE EXCEPTION 'only the agent that claimed it can release it (claimed by %)', coalesce(h.claimed_by, 'nobody') USING ERRCODE = 'P0001';
    END IF;
    UPDATE watchtower.handoffs SET status = 'open', claimed_by = NULL, claimed_session_key = NULL, claimed_at = NULL
     WHERE id = p_id RETURNING * INTO h;
    v_kind := 'released';
  ELSIF p_action = 'done' THEN
    IF NOT (h.status = 'open' OR (h.status = 'claimed' AND h.claimed_by = p_actor)) THEN
      RAISE EXCEPTION 'handoff is %, claimed by %', h.status, coalesce(h.claimed_by, 'nobody') USING ERRCODE = 'P0001';
    END IF;
    UPDATE watchtower.handoffs SET status = 'done', closed_at = now(), outcome = left(p_text, 4000),
           claimed_by = coalesce(claimed_by, p_actor), claimed_session_key = coalesce(claimed_session_key, p_session_key)
     WHERE id = p_id RETURNING * INTO h;
    v_kind := 'done';
  ELSIF p_action = 'cancel' THEN
    IF h.status NOT IN ('open', 'claimed') THEN RAISE EXCEPTION 'handoff is already %', h.status USING ERRCODE = 'P0001'; END IF;
    IF p_actor IS DISTINCT FROM h.from_agent AND p_actor IS DISTINCT FROM h.claimed_by AND p_actor <> 'human' THEN
      RAISE EXCEPTION 'only its author, its claimer or a human can cancel it' USING ERRCODE = 'P0001';
    END IF;
    UPDATE watchtower.handoffs SET status = 'cancelled', closed_at = now(), outcome = left(p_text, 4000)
     WHERE id = p_id RETURNING * INTO h;
    v_kind := 'cancelled';
  ELSIF p_action = 'note' THEN
    IF h.status NOT IN ('open', 'claimed') THEN RAISE EXCEPTION 'handoff is already %', h.status USING ERRCODE = 'P0001'; END IF;
    IF coalesce(p_text, '') = '' THEN RAISE EXCEPTION 'a note needs text' USING ERRCODE = 'P0001'; END IF;
    v_kind := 'note';
  ELSE
    RAISE EXCEPTION 'unknown action %', p_action USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO watchtower.coordination_log (project_slug, handoff_id, kind, actor, model, session_key, text)
  VALUES (h.project_slug, h.id, v_kind, p_actor, p_model, p_session_key, left(p_text, 4000));
  RETURN h;
END;
$$;

-- Creation and its log entry together.
CREATE OR REPLACE FUNCTION watchtower.log_handoff_created()
RETURNS trigger LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
BEGIN
  INSERT INTO watchtower.coordination_log (project_slug, handoff_id, kind, actor, model, session_key, text)
  VALUES (NEW.project_slug, NEW.id, 'created', NEW.from_agent, NEW.from_model, NEW.from_session_key, NEW.title);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_handoff_created ON watchtower.handoffs;
CREATE TRIGGER trg_handoff_created
  AFTER INSERT ON watchtower.handoffs
  FOR EACH ROW EXECUTE FUNCTION watchtower.log_handoff_created();

-- Forgetting a session forgets the handoffs it left and what it logged.
CREATE OR REPLACE FUNCTION watchtower.forget_session_handoffs()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path = watchtower, public
AS $$
BEGIN
  DELETE FROM watchtower.coordination_log WHERE session_key = OLD.session_key
     OR handoff_id IN (SELECT id FROM watchtower.handoffs WHERE from_session_key = OLD.session_key);
  DELETE FROM watchtower.handoffs WHERE from_session_key = OLD.session_key;
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS trg_forget_session_handoffs ON watchtower.coding_sessions;
CREATE TRIGGER trg_forget_session_handoffs
  AFTER DELETE ON watchtower.coding_sessions
  FOR EACH ROW EXECUTE FUNCTION watchtower.forget_session_handoffs();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
