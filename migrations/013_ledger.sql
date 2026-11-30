-- Watchtower — The ledger: what each agent was told, and revocation
--
-- The injection log (005) already records which lessons went into which
-- session, on which model and channel. This adds what is needed to answer
-- "who was told lesson X?" quickly, and an append-only record of
-- revocations: a lesson withdrawn, why, by whom, and how far it had
-- reached. Briefs in the project carry a factual withdrawal notice for a
-- while, because an agent may have copied the lesson into notes, rules
-- or memory that Watchtower does not control.
--
-- Idempotent. Requires 012_guards.sql.

CREATE INDEX IF NOT EXISTS idx_injections_lesson_ids ON watchtower.injections USING gin (lesson_ids);

CREATE TABLE IF NOT EXISTS watchtower.revocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key: the record outlives the lesson.
  lesson_id UUID NOT NULL,
  project_slug TEXT,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  revoked_by TEXT NOT NULL DEFAULT 'owner',
  -- How far it had reached when withdrawn.
  sessions_shown INT NOT NULL DEFAULT 0,
  models TEXT[] NOT NULL DEFAULT '{}',
  notify_until TIMESTAMPTZ NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_revocations_project ON watchtower.revocations (project_slug, notify_until DESC);
CREATE INDEX IF NOT EXISTS idx_revocations_lesson ON watchtower.revocations (lesson_id);

CREATE OR REPLACE FUNCTION watchtower.revocations_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'watchtower.revocations is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_revocations_append_only ON watchtower.revocations;
CREATE TRIGGER trg_revocations_append_only
  BEFORE UPDATE ON watchtower.revocations
  FOR EACH ROW EXECUTE FUNCTION watchtower.revocations_append_only();

-- How far one lesson reached: counts only, never session content.
CREATE OR REPLACE FUNCTION watchtower.lesson_exposure(p_lesson_id UUID)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = watchtower, public
AS $$
  WITH i AS (SELECT * FROM watchtower.injections WHERE lesson_ids @> ARRAY[p_lesson_id])
  SELECT jsonb_build_object(
    'shown', (SELECT count(*) FROM i WHERE arm = 'on'),
    'withheld', (SELECT count(*) FROM i WHERE arm = 'off'),
    'sessions', (SELECT count(DISTINCT session_key) FROM i WHERE arm = 'on'),
    'first_at', (SELECT min(created_at) FROM i WHERE arm = 'on'),
    'last_at', (SELECT max(created_at) FROM i WHERE arm = 'on'),
    'by_model', (SELECT coalesce(jsonb_object_agg(m, n), '{}') FROM (SELECT coalesce(model, 'unknown') m, count(DISTINCT session_key) n FROM i WHERE arm = 'on' GROUP BY 1) x),
    'by_channel', (SELECT coalesce(jsonb_object_agg(channel, n), '{}') FROM (SELECT channel, count(*) n FROM i WHERE arm = 'on' GROUP BY 1) x),
    'by_harness', (SELECT coalesce(jsonb_object_agg(h, n), '{}') FROM (SELECT coalesce(harness, 'unknown') h, count(DISTINCT session_key) n FROM i WHERE arm = 'on' GROUP BY 1) x)
  )
$$;

-- Evidence per lesson for the portable export: sessions by source and model.
CREATE OR REPLACE FUNCTION watchtower.lesson_evidence_summary(p_lesson_ids UUID[])
RETURNS TABLE (lesson_id UUID, sources JSONB, models JSONB)
LANGUAGE sql STABLE
SET search_path = watchtower, public
AS $$
  SELECT ls.lesson_id,
         (SELECT coalesce(jsonb_object_agg(src, n), '{}') FROM (SELECT s2.source src, count(*) n FROM watchtower.lesson_sightings l2 JOIN watchtower.coding_sessions s2 ON s2.id = l2.session_id WHERE l2.lesson_id = ls.lesson_id GROUP BY 1) a),
         (SELECT coalesce(jsonb_object_agg(m, n), '{}') FROM (SELECT coalesce(s3.model, 'unknown') m, count(*) n FROM watchtower.lesson_sightings l3 JOIN watchtower.coding_sessions s3 ON s3.id = l3.session_id WHERE l3.lesson_id = ls.lesson_id GROUP BY 1) b)
    FROM (SELECT DISTINCT lesson_id FROM watchtower.lesson_sightings WHERE lesson_id = ANY (p_lesson_ids)) ls
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
