-- Watchtower — Brain
--
-- Lessons: what past sessions on a project tried, what failed, the
-- error that came back, and what finally worked. Written by the
-- deterministic extractor on every ingest (no model), optionally by the
-- analyzer, by agents through MCP, and by humans.
--
-- Idempotent: safe to run twice. Requires migrations/001_init.sql.

-- =============================================================================
-- SESSIONS: project, embedding model, full-text search
-- =============================================================================

ALTER TABLE watchtower.coding_sessions
  ADD COLUMN IF NOT EXISTS project_slug TEXT,
  ADD COLUMN IF NOT EXISTS embedding_model TEXT,
  ADD COLUMN IF NOT EXISTS content_hash TEXT,
  ADD COLUMN IF NOT EXISTS lessons_extracted_at TIMESTAMPTZ,
  -- content_hash the analyzer last ran on; equal means nothing new to analyze.
  ADD COLUMN IF NOT EXISTS analyzed_hash TEXT;

-- Ingest used to keep the project only inside metadata.
UPDATE watchtower.coding_sessions
   SET project_slug = metadata->>'project_slug'
 WHERE project_slug IS NULL AND metadata ? 'project_slug';

-- Vectors written before 002 all came from the Voyage default.
UPDATE watchtower.coding_sessions
   SET embedding_model = 'voyage:voyage-4-large'
 WHERE embedding IS NOT NULL AND embedding_model IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'watchtower' AND table_name = 'coding_sessions' AND column_name = 'search'
  ) THEN
    ALTER TABLE watchtower.coding_sessions
      ADD COLUMN search tsvector GENERATED ALWAYS AS (
        to_tsvector('simple', regexp_replace(
          coalesce(title, '') || ' ' ||
          coalesce(ai_summary, '') || ' ' ||
          left(coalesce(metadata->>'raw_content', ''), 20000),
          '[^[:alnum:]_]+', ' ', 'g'))
      ) STORED;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_coding_sessions_project
  ON watchtower.coding_sessions (project_slug, session_started_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_coding_sessions_search
  ON watchtower.coding_sessions USING gin (search);

ALTER TABLE watchtower.session_chunks
  ADD COLUMN IF NOT EXISTS embedding_model TEXT;
UPDATE watchtower.session_chunks
   SET embedding_model = 'voyage:voyage-4-large'
 WHERE embedding IS NOT NULL AND embedding_model IS NULL;

CREATE OR REPLACE FUNCTION watchtower.touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_coding_sessions_updated_at ON watchtower.coding_sessions;
CREATE TRIGGER trg_coding_sessions_updated_at
  BEFORE UPDATE ON watchtower.coding_sessions
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

-- =============================================================================
-- LESSONS
-- =============================================================================

CREATE TABLE IF NOT EXISTS watchtower.lessons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- NULL means "every project" (a lesson about the toolchain, not a repo).
  project_slug TEXT,
  fingerprint TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('error', 'dead_end', 'fix', 'correction', 'insight')),
  title TEXT NOT NULL,
  error_type TEXT,
  example TEXT,
  attempted TEXT,
  resolution TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'resolved', 'dismissed', 'superseded')),
  superseded_by UUID REFERENCES watchtower.lessons(id) ON DELETE SET NULL,
  -- Came back after it was marked resolved.
  regressed BOOLEAN NOT NULL DEFAULT false,
  confidence REAL NOT NULL DEFAULT 0.5 CHECK (confidence >= 0 AND confidence <= 1),
  session_count INT NOT NULL DEFAULT 0,
  -- extractor | analyzer | agent | human
  origin TEXT NOT NULL DEFAULT 'extractor',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  embedding vector(1024),
  embedding_model TEXT,
  metadata JSONB NOT NULL DEFAULT '{}',
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', regexp_replace(coalesce(title, '') || ' ' || coalesce(error_type, ''), '[^[:alnum:]_]+', ' ', 'g')), 'A') ||
    setweight(to_tsvector('simple', regexp_replace(coalesce(resolution, '') || ' ' || coalesce(attempted, ''), '[^[:alnum:]_]+', ' ', 'g')), 'B') ||
    setweight(to_tsvector('simple', regexp_replace(coalesce(example, ''), '[^[:alnum:]_]+', ' ', 'g')), 'C')
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lessons_project_fingerprint UNIQUE NULLS NOT DISTINCT (project_slug, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_lessons_project_rank
  ON watchtower.lessons (project_slug, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_lessons_search ON watchtower.lessons USING gin (search);
CREATE INDEX IF NOT EXISTS idx_lessons_embedding_half ON watchtower.lessons
  USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops) WITH (m = 16, ef_construction = 64);

DROP TRIGGER IF EXISTS trg_lessons_updated_at ON watchtower.lessons;
CREATE TRIGGER trg_lessons_updated_at
  BEFORE UPDATE ON watchtower.lessons
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

-- Which sessions saw which lesson. The evidence trail: every lesson can
-- be traced back to the transcripts that produced it.
CREATE TABLE IF NOT EXISTS watchtower.lesson_sightings (
  lesson_id UUID NOT NULL REFERENCES watchtower.lessons(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES watchtower.coding_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  excerpt TEXT,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lesson_id, session_id)
);
CREATE INDEX IF NOT EXISTS idx_lesson_sightings_session ON watchtower.lesson_sightings (session_id);

-- =============================================================================
-- RECORD
-- =============================================================================

-- Upsert a batch of lesson candidates from one session.
--
-- A repeat POST of the same session (Claude Code fires Stop every turn)
-- updates the sighting but does not count the session twice. A lesson a
-- human dismissed stays dismissed. A resolved lesson that shows up open
-- in a later session is reopened and flagged `regressed`, and keeps the
-- old resolution so the brief can say "this was fixed once by X".
CREATE OR REPLACE FUNCTION watchtower.record_lessons(
  p_session_id UUID,
  p_project_slug TEXT,
  p_lessons JSONB,
  p_origin TEXT DEFAULT 'extractor'
)
RETURNS INT
LANGUAGE plpgsql
SET search_path = watchtower, public, extensions
AS $$
DECLARE
  c JSONB;
  v_id UUID;
  v_new_sighting BOOLEAN;
  v_status TEXT;
  v_count INT := 0;
BEGIN
  FOR c IN SELECT * FROM jsonb_array_elements(coalesce(p_lessons, '[]'::jsonb))
  LOOP
    v_status := coalesce(c->>'status', 'open');

    INSERT INTO watchtower.lessons AS l (
      project_slug, fingerprint, kind, title, error_type, example, attempted,
      resolution, status, confidence, origin, resolved_at, session_count
    ) VALUES (
      p_project_slug,
      c->>'fingerprint',
      c->>'kind',
      left(c->>'title', 400),
      c->>'error_type',
      left(c->>'example', 1000),
      left(c->>'attempted', 600),
      left(c->>'resolution', 800),
      v_status,
      least(1, greatest(0, coalesce((c->>'confidence')::real, 0.5))),
      coalesce(p_origin, 'extractor'),
      CASE WHEN v_status = 'resolved' THEN now() END,
      0
    )
    ON CONFLICT ON CONSTRAINT lessons_project_fingerprint DO UPDATE SET
      last_seen_at = now(),
      -- Wording a human, the analyzer or an agent chose outranks the
      -- regex's raw text, which every later Stop would otherwise re-apply.
      title = CASE WHEN l.origin IN ('human', 'analyzer', 'agent') AND EXCLUDED.origin = 'extractor' THEN l.title ELSE EXCLUDED.title END,
      attempted = coalesce(EXCLUDED.attempted, l.attempted),
      example = coalesce(EXCLUDED.example, l.example),
      resolution = CASE WHEN l.origin IN ('human', 'analyzer', 'agent') AND EXCLUDED.origin = 'extractor'
                        THEN coalesce(l.resolution, EXCLUDED.resolution)
                        ELSE coalesce(EXCLUDED.resolution, l.resolution) END,
      confidence = greatest(l.confidence, EXCLUDED.confidence)
    RETURNING id INTO v_id;

    -- No session: an agent or a human wrote the lesson directly.
    IF p_session_id IS NULL THEN
      v_new_sighting := false;
    ELSE
      INSERT INTO watchtower.lesson_sightings (lesson_id, session_id, status, excerpt)
      VALUES (v_id, p_session_id, v_status, left(c->>'example', 1000))
      ON CONFLICT (lesson_id, session_id) DO UPDATE
        SET status = EXCLUDED.status, excerpt = EXCLUDED.excerpt, seen_at = now()
      RETURNING (xmax = 0) INTO v_new_sighting;
    END IF;

    UPDATE watchtower.lessons l SET
      session_count = l.session_count + CASE WHEN v_new_sighting THEN 1 ELSE 0 END,
      confidence = least(0.99, l.confidence + CASE WHEN v_new_sighting AND l.session_count > 0 THEN 0.05 ELSE 0 END),
      status = CASE
        WHEN l.status IN ('dismissed', 'superseded') THEN l.status
        WHEN v_status = 'resolved' THEN 'resolved'
        WHEN l.status = 'resolved' AND v_new_sighting AND l.session_count > 0 THEN 'open'
        ELSE l.status
      END,
      regressed = l.regressed OR (l.status = 'resolved' AND v_status = 'open' AND v_new_sighting AND l.session_count > 0),
      resolved_at = CASE WHEN v_status = 'resolved' THEN now() ELSE l.resolved_at END
    WHERE l.id = v_id;

    v_count := v_count + 1;
  END LOOP;

  IF p_session_id IS NOT NULL THEN
    UPDATE watchtower.coding_sessions SET lessons_extracted_at = now() WHERE id = p_session_id;
  END IF;
  RETURN v_count;
END;
$$;

-- =============================================================================
-- RECALL
-- =============================================================================

-- How much a lesson matters before any query: confidence, how many
-- sessions hit it, and a 30-day half-life that never decays below a
-- quarter (an error that bit you ten times last year still matters).
CREATE OR REPLACE FUNCTION watchtower.lesson_weight(l watchtower.lessons)
RETURNS DOUBLE PRECISION
LANGUAGE sql STABLE
AS $$
  SELECT
    l.confidence
    * (1 + ln(1 + greatest(l.session_count, 1)))
    * (0.25 + 0.75 * power(0.5, extract(epoch FROM (now() - l.last_seen_at)) / 86400.0 / 30.0))
    * CASE
        WHEN l.kind = 'correction' THEN 1.4
        WHEN l.regressed THEN 1.3
        WHEN l.kind = 'error' AND l.resolution IS NOT NULL THEN 1.2
        WHEN l.kind = 'error' THEN 1.0
        WHEN l.kind = 'fix' THEN 0.9
        WHEN l.kind = 'insight' THEN 0.9
        ELSE 0.8
      END;
$$;

-- Text is indexed with punctuation turned into spaces: the `simple`
-- parser keeps "page.waitForSelector" and "auth.spec.ts" as single
-- lexemes otherwise, and a search for "waitForSelector" or "auth" misses.
--
-- Hybrid recall: full-text (`p_tsquery`, an OR of sanitized terms) and
-- vector search fused with Reciprocal Rank Fusion (k = 60), multiplied
-- by lesson_weight. With neither a query nor an embedding it returns
-- the project's most important lessons, which is the session-start brief.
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
         OR (p_include_global AND l.project_slug IS NULL)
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

-- Hybrid search over whole sessions, same fusion, newest first on ties.
CREATE OR REPLACE FUNCTION watchtower.recall_sessions(
  p_project_slug TEXT DEFAULT NULL,
  p_tsquery TEXT DEFAULT NULL,
  p_query_embedding vector(1024) DEFAULT NULL,
  p_embedding_model TEXT DEFAULT NULL,
  p_limit INT DEFAULT 8
)
RETURNS TABLE (
  id UUID,
  session_key TEXT,
  project_slug TEXT,
  source TEXT,
  title TEXT,
  ai_summary TEXT,
  category TEXT,
  message_count INT,
  session_started_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ,
  score DOUBLE PRECISION
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH scoped AS (
    SELECT s.*
      FROM watchtower.coding_sessions s
     WHERE p_project_slug IS NULL OR s.project_slug = p_project_slug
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
     ORDER BY s.embedding <=> p_query_embedding
     LIMIT 50
  ),
  fused AS (
    SELECT coalesce(f.id, v.id) AS id,
           coalesce(1.0 / (60 + f.r), 0) + coalesce(1.0 / (60 + v.r), 0) AS rrf
      FROM fts f FULL OUTER JOIN vec v ON v.id = f.id
  )
  SELECT s.id, s.session_key, s.project_slug, s.source, s.title, s.ai_summary, s.category,
         s.message_count, s.session_started_at, s.created_at,
         CASE WHEN p_query_embedding IS NULL AND coalesce(p_tsquery, '') = ''
              THEN extract(epoch FROM coalesce(s.session_started_at, s.created_at))
              ELSE fu.rrf * 60
         END AS score
    FROM scoped s
    LEFT JOIN fused fu ON fu.id = s.id
   WHERE (p_query_embedding IS NULL AND coalesce(p_tsquery, '') = '') OR fu.id IS NOT NULL
   ORDER BY score DESC
   LIMIT greatest(1, least(p_limit, 50));
$$;

-- One-call overview for a project (or everything, with NULL).
CREATE OR REPLACE FUNCTION watchtower.brain_stats(p_project_slug TEXT DEFAULT NULL)
RETURNS TABLE (
  sessions BIGINT,
  lessons BIGINT,
  open_errors BIGINT,
  resolved_errors BIGINT,
  regressions BIGINT,
  corrections BIGINT,
  last_session_at TIMESTAMPTZ
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  SELECT
    (SELECT count(*) FROM watchtower.coding_sessions s WHERE p_project_slug IS NULL OR s.project_slug = p_project_slug),
    count(*) FILTER (WHERE l.status NOT IN ('dismissed', 'superseded')),
    count(*) FILTER (WHERE l.kind = 'error' AND l.status = 'open'),
    count(*) FILTER (WHERE l.kind = 'error' AND l.status = 'resolved'),
    count(*) FILTER (WHERE l.regressed AND l.status = 'open'),
    count(*) FILTER (WHERE l.kind = 'correction' AND l.status NOT IN ('dismissed', 'superseded')),
    (SELECT max(coalesce(s.session_started_at, s.created_at)) FROM watchtower.coding_sessions s WHERE p_project_slug IS NULL OR s.project_slug = p_project_slug)
  FROM watchtower.lessons l
  WHERE p_project_slug IS NULL OR l.project_slug = p_project_slug;
$$;

-- Tables created by a role other than the one that ran the default
-- privileges in 000_local_roles.sql would be unreadable to PostgREST.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

-- PostgREST caches the schema; tell it about the new tables and RPCs.
NOTIFY pgrst, 'reload schema';
