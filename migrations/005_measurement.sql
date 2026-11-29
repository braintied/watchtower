-- Watchtower — Measurement, approval, evidence, staleness
--
-- Memory can hurt the strongest models (REM, arXiv 2610.27377: -2.0 to
-- -9.1 points) and harms 4.8-9.9% of tasks (MemDev-Bench, 2610.27524),
-- so every injection is logged and a randomised share of sessions gets a
-- lesson class withheld. Per (lesson class, model, harness) Watchtower can
-- then say whether showing it helped: the error came back less often,
-- for less cost, without more human corrections.
--
-- Idempotent. Requires 004_intelligence.sql.

-- Which model and harness ran a session, and the commit it started from.
ALTER TABLE watchtower.coding_sessions
  ADD COLUMN IF NOT EXISTS model TEXT,
  ADD COLUMN IF NOT EXISTS git_head TEXT;
CREATE INDEX IF NOT EXISTS idx_coding_sessions_model ON watchtower.coding_sessions (model);

-- Approval for rules files (human only) and mechanical staleness.
ALTER TABLE watchtower.lessons
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS stale_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS stale_reason TEXT;

-- =============================================================================
-- INJECTION LOG (append-only)
-- =============================================================================

-- One row per decision to inject or withhold lessons into a session.
-- Lesson ids and counts only, never lesson text, so the log holds nothing
-- the lessons table does not. Rows are never updated; forgetting a session
-- removes its rows.
CREATE TABLE IF NOT EXISTS watchtower.injections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID REFERENCES watchtower.coding_sessions(id) ON DELETE CASCADE,
  session_key TEXT NOT NULL,
  project_slug TEXT,
  model TEXT,
  harness TEXT,
  -- brief | prompt | mcp | rules | memory_tool
  channel TEXT NOT NULL,
  -- on: shown; off: withheld (the randomised control arm)
  arm TEXT NOT NULL CHECK (arm IN ('on', 'off')),
  lesson_class TEXT NOT NULL,
  -- full | index (one-line pointer)
  presentation TEXT NOT NULL DEFAULT 'full',
  lesson_ids UUID[] NOT NULL DEFAULT '{}',
  chars INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_injections_triple ON watchtower.injections (lesson_class, model, harness, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_injections_session ON watchtower.injections (session_id);

CREATE OR REPLACE FUNCTION watchtower.injections_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'watchtower.injections is append-only';
END;
$$;
DROP TRIGGER IF EXISTS trg_injections_append_only ON watchtower.injections;
CREATE TRIGGER trg_injections_append_only
  BEFORE UPDATE ON watchtower.injections
  FOR EACH ROW EXECUTE FUNCTION watchtower.injections_append_only();

-- =============================================================================
-- PER-MODEL PROFILES
-- =============================================================================

-- The decision for one (lesson class, model, harness). '*' matches any.
--   pilot       randomise: show in the on arm, withhold in the off arm
--   on          show, measured to help
--   index_only  one-line pointers; detail through the recall tool
--   off         do not inject
CREATE TABLE IF NOT EXISTS watchtower.model_profiles (
  lesson_class TEXT NOT NULL,
  model TEXT NOT NULL,
  harness TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pilot', 'on', 'index_only', 'off')),
  presentation TEXT NOT NULL DEFAULT 'full' CHECK (presentation IN ('full', 'index')),
  holdout REAL NOT NULL DEFAULT 0.15 CHECK (holdout >= 0 AND holdout <= 0.5),
  decided_by TEXT NOT NULL DEFAULT 'human',
  note TEXT,
  stats JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lesson_class, model, harness)
);

-- Outcomes per triple and arm. A lesson "recurred" when the session it was
-- shown to (or withheld from) produced a sighting of it: the same error
-- fingerprint, dead end or correction happened again. Cost proxies: tool
-- errors and messages per session. Harm proxy: human corrections per
-- session.
CREATE OR REPLACE FUNCTION watchtower.gating_report(p_days INT DEFAULT 90)
RETURNS TABLE (
  lesson_class TEXT,
  model TEXT,
  harness TEXT,
  arm TEXT,
  sessions BIGINT,
  lessons_exposed BIGINT,
  lessons_recurred BIGINT,
  avg_tool_errors DOUBLE PRECISION,
  avg_corrections DOUBLE PRECISION,
  avg_messages DOUBLE PRECISION,
  avg_chars DOUBLE PRECISION
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH inj AS (
    SELECT i.* FROM watchtower.injections i
     WHERE i.created_at >= now() - make_interval(days => greatest(1, p_days))
       AND i.session_id IS NOT NULL
  ),
  exposure AS (
    SELECT i.lesson_class, coalesce(i.model, '?') AS model, coalesce(i.harness, '?') AS harness, i.arm,
           i.session_id, u.lesson_id,
           EXISTS (SELECT 1 FROM watchtower.lesson_sightings ls
                    WHERE ls.lesson_id = u.lesson_id AND ls.session_id = i.session_id) AS recurred
      FROM inj i, unnest(i.lesson_ids) AS u(lesson_id)
  ),
  per_session AS (
    SELECT DISTINCT i.lesson_class, coalesce(i.model, '?') AS model, coalesce(i.harness, '?') AS harness, i.arm, i.session_id, i.chars,
           (SELECT count(*) FROM watchtower.turns t WHERE t.session_id = i.session_id AND t.role = 'tool_error') AS tool_errors,
           (SELECT count(*) FROM watchtower.lesson_sightings ls JOIN watchtower.lessons l ON l.id = ls.lesson_id
             WHERE ls.session_id = i.session_id AND l.kind = 'correction') AS corrections,
           (SELECT coalesce(s.message_count, 0) FROM watchtower.coding_sessions s WHERE s.id = i.session_id) AS messages
      FROM inj i
  )
  SELECT p.lesson_class, p.model, p.harness, p.arm,
         count(DISTINCT p.session_id),
         (SELECT count(*) FROM exposure e WHERE (e.lesson_class, e.model, e.harness, e.arm) = (p.lesson_class, p.model, p.harness, p.arm)),
         (SELECT count(*) FROM exposure e WHERE (e.lesson_class, e.model, e.harness, e.arm) = (p.lesson_class, p.model, p.harness, p.arm) AND e.recurred),
         avg(p.tool_errors)::double precision,
         avg(p.corrections)::double precision,
         avg(p.messages)::double precision,
         avg(p.chars)::double precision
    FROM per_session p
   GROUP BY p.lesson_class, p.model, p.harness, p.arm
   ORDER BY p.lesson_class, p.model, p.harness, p.arm;
$$;

-- =============================================================================
-- RECALL: approval and staleness
-- =============================================================================

DROP FUNCTION IF EXISTS watchtower.recall_lessons(TEXT, TEXT, vector, TEXT, INT, BOOLEAN, BOOLEAN, TEXT[]);

CREATE OR REPLACE FUNCTION watchtower.recall_lessons(
  p_project_slug TEXT DEFAULT NULL,
  p_tsquery TEXT DEFAULT NULL,
  p_query_embedding vector(1024) DEFAULT NULL,
  p_embedding_model TEXT DEFAULT NULL,
  p_limit INT DEFAULT 12,
  p_include_global BOOLEAN DEFAULT true,
  p_include_resolved BOOLEAN DEFAULT true,
  p_files TEXT[] DEFAULT NULL,
  p_include_stale BOOLEAN DEFAULT false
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
  files TEXT[],
  scope TEXT,
  project_count INT,
  file_match BOOLEAN,
  approved_at TIMESTAMPTZ,
  stale_at TIMESTAMPTZ,
  score DOUBLE PRECISION
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH live AS (
    SELECT l.* FROM watchtower.lessons l
     WHERE l.status NOT IN ('dismissed', 'superseded')
       AND (p_include_stale OR l.stale_at IS NULL)
       AND (p_include_resolved OR l.status = 'open' OR l.kind = 'correction')
  ),
  sig AS (
    SELECT l.signature, count(DISTINCT l.project_slug)::int AS n
      FROM live l
     WHERE l.signature IS NOT NULL AND l.project_slug IS NOT NULL
     GROUP BY l.signature
    HAVING count(DISTINCT l.project_slug) >= 3
  ),
  own AS (
    SELECT l.*, 'project'::text AS scope, NULL::int AS project_count, watchtower.lesson_weight(l) AS w
      FROM live l
     WHERE p_project_slug IS NULL OR l.project_slug = p_project_slug
  ),
  glob AS (
    SELECT l.*, 'global'::text, NULL::int, watchtower.lesson_weight(l)
      FROM live l
     WHERE p_include_global AND p_project_slug IS NOT NULL
       AND l.project_slug IS NULL AND l.origin IN ('agent', 'human')
  ),
  tool AS (
    SELECT DISTINCT ON (l.signature) l.*, 'toolchain'::text, sig.n, watchtower.lesson_weight(l)
      FROM live l JOIN sig ON sig.signature = l.signature
     WHERE p_include_global AND p_project_slug IS NOT NULL
       AND l.project_slug IS DISTINCT FROM p_project_slug
       AND NOT EXISTS (SELECT 1 FROM live o WHERE o.project_slug = p_project_slug AND o.signature = l.signature)
     ORDER BY l.signature, (l.resolution IS NOT NULL) DESC, l.last_seen_at DESC
  ),
  scoped AS (
    SELECT * FROM own UNION ALL SELECT * FROM glob UNION ALL SELECT * FROM tool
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
  ),
  ranked AS (
    SELECT s.*,
           watchtower.files_overlap(s.files, p_files) AS file_match,
           CASE WHEN (SELECT active FROM searching)
                THEN fu.rrf * 60 * s.w
                ELSE s.w
           END
           * CASE WHEN watchtower.files_overlap(s.files, p_files) THEN 1.8 ELSE 1 END
           * CASE WHEN s.scope = 'toolchain' THEN least(1.2, 0.5 + 0.1 * s.project_count) ELSE 1 END AS score
      FROM scoped s
      LEFT JOIN fused fu ON fu.id = s.id
     WHERE NOT (SELECT active FROM searching) OR fu.id IS NOT NULL
  )
  SELECT r.id, r.project_slug, r.kind, r.title, r.error_type, r.attempted, r.resolution,
         r.status, r.regressed, r.confidence, r.session_count, r.first_seen_at,
         r.last_seen_at, r.origin, r.files, r.scope, r.project_count, r.file_match, r.approved_at, r.stale_at, r.score
    FROM ranked r
   ORDER BY r.score DESC, r.last_seen_at DESC
   LIMIT greatest(1, least(p_limit, 100));
$$;

-- Mark lessons stale (cited files gone, a dependency changed). Stale
-- lessons stop appearing in recall; the evidence stays. A later sighting
-- clears the mark: the problem is evidently still real.
CREATE OR REPLACE FUNCTION watchtower.mark_stale(p_ids UUID[], p_reason TEXT)
RETURNS INT
LANGUAGE sql
SET search_path = watchtower, public, extensions
AS $$
  WITH u AS (
    UPDATE watchtower.lessons SET stale_at = now(), stale_reason = left(p_reason, 300)
     WHERE id = ANY (p_ids) AND stale_at IS NULL
    RETURNING 1
  )
  SELECT count(*)::int FROM u;
$$;

CREATE OR REPLACE FUNCTION watchtower.clear_stale_on_sighting()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE watchtower.lessons SET stale_at = NULL, stale_reason = NULL
   WHERE id = NEW.lesson_id AND stale_at IS NOT NULL;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_sighting_clears_stale ON watchtower.lesson_sightings;
CREATE TRIGGER trg_sighting_clears_stale
  AFTER INSERT ON watchtower.lesson_sightings
  FOR EACH ROW EXECUTE FUNCTION watchtower.clear_stale_on_sighting();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
