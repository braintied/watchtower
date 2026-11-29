-- Watchtower — Turns, forgetting, retention
--
-- turns: every user message, labelled (personal, business, code, planning,
-- idea, other), and what the agent did (agent). One row per distinct turn
-- per session; a repeated Stop re-sends the transcript and must not
-- duplicate it, so rows are keyed by a hash of role, text and occurrence.
--
-- Idempotent. Requires 002_brain.sql.

CREATE TABLE IF NOT EXISTS watchtower.turns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES watchtower.coding_sessions(id) ON DELETE CASCADE,
  turn_key TEXT NOT NULL,
  ordinal INT NOT NULL,
  project_slug TEXT,
  source TEXT NOT NULL,
  -- user | assistant | tool | tool_error
  role TEXT NOT NULL,
  tool TEXT,
  category TEXT NOT NULL
    CHECK (category IN ('personal', 'business', 'code', 'planning', 'idea', 'agent', 'other')),
  categories TEXT[] NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL DEFAULT 0.5,
  -- rules | analyzer | human
  classified_by TEXT NOT NULL DEFAULT 'rules',
  text TEXT NOT NULL,
  occurred_at TIMESTAMPTZ,
  search tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', regexp_replace(left(text, 20000), '[^[:alnum:]_]+', ' ', 'g'))
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT turns_session_key UNIQUE (session_id, turn_key)
);

CREATE INDEX IF NOT EXISTS idx_turns_category_time ON watchtower.turns (category, occurred_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_turns_project_time ON watchtower.turns (project_slug, occurred_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_turns_session ON watchtower.turns (session_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_turns_search ON watchtower.turns USING gin (search);
CREATE INDEX IF NOT EXISTS idx_turns_categories ON watchtower.turns USING gin (categories);

DROP TRIGGER IF EXISTS trg_turns_updated_at ON watchtower.turns;
CREATE TRIGGER trg_turns_updated_at
  BEFORE UPDATE ON watchtower.turns
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

-- Upsert one session's turns. A label a human or the analyzer set is kept
-- when the rules see the same turn again.
CREATE OR REPLACE FUNCTION watchtower.record_turns(
  p_session_id UUID,
  p_project_slug TEXT,
  p_source TEXT,
  p_turns JSONB
)
RETURNS INT
LANGUAGE plpgsql
SET search_path = watchtower, public, extensions
AS $$
DECLARE
  v_count INT;
BEGIN
  INSERT INTO watchtower.turns AS t (
    session_id, turn_key, ordinal, project_slug, source, role, tool,
    category, categories, confidence, classified_by, text, occurred_at
  )
  SELECT
    p_session_id,
    x->>'turn_key',
    (x->>'ordinal')::int,
    p_project_slug,
    p_source,
    x->>'role',
    x->>'tool',
    x->>'category',
    coalesce(ARRAY(SELECT jsonb_array_elements_text(x->'categories')), '{}'),
    coalesce((x->>'confidence')::real, 0.5),
    'rules',
    left(x->>'text', 8000),
    nullif(x->>'occurred_at', '')::timestamptz
  FROM jsonb_array_elements(coalesce(p_turns, '[]'::jsonb)) AS x
  ON CONFLICT ON CONSTRAINT turns_session_key DO UPDATE SET
    ordinal = EXCLUDED.ordinal,
    project_slug = EXCLUDED.project_slug,
    occurred_at = coalesce(t.occurred_at, EXCLUDED.occurred_at),
    category = CASE WHEN t.classified_by = 'rules' THEN EXCLUDED.category ELSE t.category END,
    categories = CASE WHEN t.classified_by = 'rules' THEN EXCLUDED.categories ELSE t.categories END,
    confidence = CASE WHEN t.classified_by = 'rules' THEN EXCLUDED.confidence ELSE t.confidence END;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Search turns: by category (primary or any label), role, project, time,
-- and full text. Newest first; with a query, best match first.
CREATE OR REPLACE FUNCTION watchtower.search_turns(
  p_tsquery TEXT DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_project_slug TEXT DEFAULT NULL,
  p_role TEXT DEFAULT NULL,
  p_since TIMESTAMPTZ DEFAULT NULL,
  p_limit INT DEFAULT 50
)
RETURNS TABLE (
  id UUID,
  session_id UUID,
  session_key TEXT,
  project_slug TEXT,
  source TEXT,
  role TEXT,
  tool TEXT,
  category TEXT,
  categories TEXT[],
  confidence REAL,
  classified_by TEXT,
  text TEXT,
  occurred_at TIMESTAMPTZ,
  rank REAL
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  SELECT t.id, t.session_id, s.session_key, t.project_slug, t.source, t.role, t.tool,
         t.category, t.categories, t.confidence, t.classified_by, t.text,
         coalesce(t.occurred_at, s.session_started_at, t.created_at) AS occurred_at,
         CASE WHEN coalesce(p_tsquery, '') = '' THEN 0::real
              ELSE ts_rank_cd(t.search, to_tsquery('simple', p_tsquery), 32) END AS rank
    FROM watchtower.turns t
    JOIN watchtower.coding_sessions s ON s.id = t.session_id
   WHERE (p_category IS NULL OR t.category = p_category OR p_category = ANY (t.categories))
     AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
     AND (p_role IS NULL OR t.role = p_role OR (p_role = 'agent' AND t.role <> 'user'))
     AND (p_since IS NULL OR coalesce(t.occurred_at, t.created_at) >= p_since)
     AND (coalesce(p_tsquery, '') = '' OR t.search @@ to_tsquery('simple', p_tsquery))
   ORDER BY rank DESC, coalesce(t.occurred_at, s.session_started_at, t.created_at) DESC, t.ordinal DESC
   LIMIT greatest(1, least(p_limit, 500));
$$;

-- Counts per category over a window, for the board and `watchtower stats`.
CREATE OR REPLACE FUNCTION watchtower.turn_stats(
  p_project_slug TEXT DEFAULT NULL,
  p_days INT DEFAULT 30
)
RETURNS TABLE (category TEXT, turns BIGINT, sessions BIGINT, last_at TIMESTAMPTZ)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  SELECT t.category, count(*), count(DISTINCT t.session_id), max(coalesce(t.occurred_at, t.created_at))
    FROM watchtower.turns t
   WHERE (p_project_slug IS NULL OR t.project_slug = p_project_slug)
     AND coalesce(t.occurred_at, t.created_at) >= now() - make_interval(days => greatest(1, p_days))
   GROUP BY t.category
   ORDER BY count(*) DESC;
$$;

-- =============================================================================
-- FORGET AND RETAIN
-- =============================================================================

-- Delete a session and everything derived from it: turns, chunks,
-- sightings, and lessons that no other session (and no person or agent)
-- vouched for. Returns what was removed.
CREATE OR REPLACE FUNCTION watchtower.forget_session(p_session_key TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = watchtower, public, extensions
AS $$
DECLARE
  v_id UUID;
  v_lessons UUID[];
  v_turns INT;
  v_deleted_lessons INT;
BEGIN
  SELECT id INTO v_id FROM watchtower.coding_sessions WHERE session_key = p_session_key;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('found', false);
  END IF;
  SELECT array_agg(lesson_id) INTO v_lessons FROM watchtower.lesson_sightings WHERE session_id = v_id;
  SELECT count(*) INTO v_turns FROM watchtower.turns WHERE session_id = v_id;
  DELETE FROM watchtower.coding_sessions WHERE id = v_id;  -- cascades turns, chunks, sightings
  WITH gone AS (
    DELETE FROM watchtower.lessons l
     WHERE l.id = ANY (coalesce(v_lessons, '{}'))
       AND l.origin IN ('extractor', 'analyzer')
       AND NOT EXISTS (SELECT 1 FROM watchtower.lesson_sightings ls WHERE ls.lesson_id = l.id)
    RETURNING 1
  )
  SELECT count(*) INTO v_deleted_lessons FROM gone;
  -- Lessons other sessions still back keep their evidence count honest.
  UPDATE watchtower.lessons l
     SET session_count = (SELECT count(*) FROM watchtower.lesson_sightings ls WHERE ls.lesson_id = l.id)
   WHERE l.id = ANY (coalesce(v_lessons, '{}'));
  RETURN jsonb_build_object('found', true, 'session_id', v_id, 'turns', v_turns, 'lessons_deleted', v_deleted_lessons);
END;
$$;

-- Retention: forget every session older than p_days. Lessons that other,
-- newer sessions back survive.
CREATE OR REPLACE FUNCTION watchtower.prune_sessions(p_days INT)
RETURNS INT
LANGUAGE plpgsql
SET search_path = watchtower, public, extensions
AS $$
DECLARE
  k TEXT;
  n INT := 0;
BEGIN
  IF p_days IS NULL OR p_days < 1 THEN
    RAISE EXCEPTION 'prune_sessions needs a positive number of days';
  END IF;
  FOR k IN
    SELECT session_key FROM watchtower.coding_sessions
     WHERE coalesce(session_ended_at, session_started_at, created_at) < now() - make_interval(days => p_days)
  LOOP
    PERFORM watchtower.forget_session(k);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

-- =============================================================================
-- RECALL: only deliberate global lessons reach every project
-- =============================================================================

CREATE OR REPLACE FUNCTION watchtower.recall_lessons(
  p_project_slug TEXT DEFAULT NULL,
  p_tsquery TEXT DEFAULT NULL,
  p_query_embedding vector(1024) DEFAULT NULL,
  p_embedding_model TEXT DEFAULT NULL,
  p_limit INT DEFAULT 12,
  p_include_global BOOLEAN DEFAULT true,
  p_include_resolved BOOLEAN DEFAULT true
)
RETURNS TABLE (
  id UUID,
  project_slug TEXT,
  kind TEXT,
  title TEXT,
  error_type TEXT,
  attempted TEXT,
  resolution TEXT,
  status TEXT,
  regressed BOOLEAN,
  confidence REAL,
  session_count INT,
  first_seen_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ,
  origin TEXT,
  score DOUBLE PRECISION
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH scoped AS (
    SELECT l.*
      FROM watchtower.lessons l
     WHERE l.status NOT IN ('dismissed', 'superseded')
       AND (p_include_resolved OR l.status = 'open' OR l.kind = 'correction')
       AND (
         p_project_slug IS NULL
         OR l.project_slug = p_project_slug
         -- Global means someone chose it: an agent or a human. A lesson
         -- that is project-less only because its session had no repo
         -- (a terminal command in ~/Downloads) must not reach every brief.
         OR (p_include_global AND l.project_slug IS NULL AND l.origin IN ('agent', 'human'))
       )
  ),
  fts AS (
    SELECT s.id, row_number() OVER (ORDER BY ts_rank_cd(s.search, q, 32) DESC) AS r
      FROM scoped s, to_tsquery('simple', p_tsquery) q
     WHERE p_tsquery IS NOT NULL AND p_tsquery <> '' AND s.search @@ q
     ORDER BY ts_rank_cd(s.search, q, 32) DESC
     LIMIT 50
  ),
  vec AS (
    SELECT s.id, row_number() OVER (ORDER BY s.embedding <=> p_query_embedding) AS r
      FROM scoped s
     WHERE p_query_embedding IS NOT NULL
       AND s.embedding IS NOT NULL
       AND s.embedding_model IS NOT DISTINCT FROM p_embedding_model
       AND 1 - (s.embedding <=> p_query_embedding) >= 0.35
     ORDER BY s.embedding <=> p_query_embedding
     LIMIT 50
  ),
  fused AS (
    SELECT coalesce(f.id, v.id) AS id,
           coalesce(1.0 / (60 + f.r), 0) + coalesce(1.0 / (60 + v.r), 0) AS rrf
      FROM fts f FULL OUTER JOIN vec v ON v.id = f.id
  ),
  searching AS (
    SELECT (p_query_embedding IS NOT NULL OR coalesce(p_tsquery, '') <> '') AS active
  )
  SELECT s.id, s.project_slug, s.kind, s.title, s.error_type, s.attempted, s.resolution,
         s.status, s.regressed, s.confidence, s.session_count, s.first_seen_at,
         s.last_seen_at, s.origin,
         CASE WHEN (SELECT active FROM searching)
              THEN fu.rrf * 60 * watchtower.lesson_weight(s)
              ELSE watchtower.lesson_weight(s)
         END AS score
    FROM scoped s
    LEFT JOIN fused fu ON fu.id = s.id
   WHERE NOT (SELECT active FROM searching) OR fu.id IS NOT NULL
   ORDER BY score DESC, s.last_seen_at DESC
   LIMIT greatest(1, least(p_limit, 100));
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
