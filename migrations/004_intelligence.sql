-- Watchtower — Cross-project knowledge, file-aware recall, digest
--
-- signature: an error's identity without its project. The same failure in
-- three or more repositories is a toolchain lesson and reaches every
-- project's recall, with how many projects hit it.
-- files: what a lesson is about. Recall boosts lessons about the files
-- someone is changing right now.
--
-- Idempotent. Requires 003_turns.sql.

ALTER TABLE watchtower.lessons
  ADD COLUMN IF NOT EXISTS signature TEXT,
  ADD COLUMN IF NOT EXISTS files TEXT[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_lessons_signature ON watchtower.lessons (signature) WHERE signature IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lessons_files ON watchtower.lessons USING gin (files);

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
      resolution, status, confidence, origin, resolved_at, session_count, signature, files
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
      0,
      c->>'signature',
      coalesce(ARRAY(SELECT jsonb_array_elements_text(coalesce(c->'files', '[]'::jsonb))), '{}')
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
      confidence = greatest(l.confidence, EXCLUDED.confidence),
      signature = coalesce(l.signature, EXCLUDED.signature),
      files = (SELECT coalesce(array_agg(DISTINCT f), '{}') FROM (SELECT unnest(l.files || EXCLUDED.files) AS f LIMIT 20) x)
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

-- Does a lesson mention any of these files? Paths match on their tail
-- ("tests/auth.spec.ts") or, failing that, on the file name alone.
CREATE OR REPLACE FUNCTION watchtower.files_overlap(a TEXT[], b TEXT[])
RETURNS BOOLEAN
LANGUAGE sql IMMUTABLE
AS $$
  SELECT coalesce(a && b, false) OR EXISTS (
    SELECT 1 FROM unnest(coalesce(a, '{}')) x, unnest(coalesce(b, '{}')) y
     WHERE regexp_replace(x, '^.*/', '') = regexp_replace(y, '^.*/', '')
  );
$$;

DROP FUNCTION IF EXISTS watchtower.recall_lessons(TEXT, TEXT, vector, TEXT, INT, BOOLEAN, BOOLEAN);

-- Recall, now in three scopes:
--   project    the project's own lessons
--   global     lessons an agent or a human made for every project
--   toolchain  an error signature seen in 3+ other projects, one
--              representative (a solved one if any), when this project
--              has not hit it itself
-- and a x1.8 boost for lessons about p_files.
CREATE OR REPLACE FUNCTION watchtower.recall_lessons(
  p_project_slug TEXT DEFAULT NULL,
  p_tsquery TEXT DEFAULT NULL,
  p_query_embedding vector(1024) DEFAULT NULL,
  p_embedding_model TEXT DEFAULT NULL,
  p_limit INT DEFAULT 12,
  p_include_global BOOLEAN DEFAULT true,
  p_include_resolved BOOLEAN DEFAULT true,
  p_files TEXT[] DEFAULT NULL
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
  score DOUBLE PRECISION
)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH live AS (
    SELECT l.* FROM watchtower.lessons l
     WHERE l.status NOT IN ('dismissed', 'superseded')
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
         r.last_seen_at, r.origin, r.files, r.scope, r.project_count, r.file_match, r.score
    FROM ranked r
   ORDER BY r.score DESC, r.last_seen_at DESC
   LIMIT greatest(1, least(p_limit, 100));
$$;

-- What happened in a window: the digest.
CREATE OR REPLACE FUNCTION watchtower.digest(
  p_project_slug TEXT DEFAULT NULL,
  p_days INT DEFAULT 7
)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH w AS (SELECT now() - make_interval(days => greatest(1, p_days)) AS since),
  s AS (
    SELECT * FROM watchtower.coding_sessions, w
     WHERE coalesce(session_started_at, created_at) >= w.since
       AND (p_project_slug IS NULL OR project_slug = p_project_slug)
  ),
  l AS (
    SELECT * FROM watchtower.lessons
     WHERE status NOT IN ('dismissed', 'superseded')
       AND (p_project_slug IS NULL OR project_slug = p_project_slug)
  )
  SELECT jsonb_build_object(
    'days', p_days,
    'project', p_project_slug,
    'sessions', (SELECT count(*) FROM s),
    'by_source', (SELECT coalesce(jsonb_object_agg(source, n), '{}') FROM (SELECT source, count(*) n FROM s GROUP BY source) x),
    'by_project', (SELECT coalesce(jsonb_object_agg(coalesce(project_slug, '(none)'), n), '{}') FROM (SELECT project_slug, count(*) n FROM s GROUP BY project_slug ORDER BY count(*) DESC LIMIT 15) x),
    'solved', (SELECT coalesce(jsonb_agg(jsonb_build_object('title', title, 'resolution', resolution, 'project', project_slug,
                 'hours_to_fix', round((extract(epoch FROM resolved_at - first_seen_at) / 3600)::numeric, 1)) ORDER BY resolved_at DESC), '[]')
               FROM (SELECT * FROM l, w WHERE kind = 'error' AND status = 'resolved' AND resolved_at >= w.since LIMIT 10) x),
    'new_errors', (SELECT coalesce(jsonb_agg(jsonb_build_object('title', title, 'project', project_slug, 'sessions', session_count) ORDER BY first_seen_at DESC), '[]')
               FROM (SELECT * FROM l, w WHERE kind = 'error' AND status = 'open' AND first_seen_at >= w.since LIMIT 10) x),
    'regressions', (SELECT coalesce(jsonb_agg(jsonb_build_object('title', title, 'project', project_slug, 'previous_fix', resolution)), '[]')
               FROM (SELECT * FROM l, w WHERE regressed AND status = 'open' AND last_seen_at >= w.since LIMIT 10) x),
    'struggles', (SELECT coalesce(jsonb_agg(jsonb_build_object('title', title, 'project', project_slug, 'sessions', session_count, 'since', first_seen_at) ORDER BY session_count DESC), '[]')
               FROM (SELECT * FROM l, w WHERE kind = 'error' AND status = 'open' AND session_count >= 2 AND last_seen_at >= w.since ORDER BY session_count DESC LIMIT 10) x),
    'median_hours_to_fix', (SELECT round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM resolved_at - first_seen_at) / 3600))::numeric, 1)
               FROM l, w WHERE kind = 'error' AND status = 'resolved' AND resolved_at >= w.since),
    'turns', (SELECT coalesce(jsonb_object_agg(category, n), '{}') FROM (
               SELECT t.category, count(*) n FROM watchtower.turns t, w
                WHERE coalesce(t.occurred_at, t.created_at) >= w.since
                  AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
                GROUP BY t.category) x),
    'ideas', (SELECT coalesce(jsonb_agg(jsonb_build_object('text', left(text, 300), 'at', at, 'source', source, 'project', project_slug) ORDER BY at DESC), '[]') FROM (
               SELECT t.text, coalesce(t.occurred_at, t.created_at) AS at, t.source, t.project_slug FROM watchtower.turns t, w
                WHERE t.role = 'user' AND (t.category = 'idea' OR 'idea' = ANY (t.categories))
                  AND coalesce(t.occurred_at, t.created_at) >= w.since
                  AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
                ORDER BY coalesce(t.occurred_at, t.created_at) DESC LIMIT 10) x),
    'plans', (SELECT coalesce(jsonb_agg(jsonb_build_object('text', left(text, 300), 'at', at, 'source', source, 'project', project_slug) ORDER BY at DESC), '[]') FROM (
               SELECT t.text, coalesce(t.occurred_at, t.created_at) AS at, t.source, t.project_slug FROM watchtower.turns t, w
                WHERE t.role = 'user' AND (t.category = 'planning' OR 'planning' = ANY (t.categories))
                  AND coalesce(t.occurred_at, t.created_at) >= w.since
                  AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
                ORDER BY coalesce(t.occurred_at, t.created_at) DESC LIMIT 10) x),
    'toolchain', (SELECT coalesce(jsonb_agg(jsonb_build_object('title', title, 'projects', n) ORDER BY n DESC), '[]') FROM (
               SELECT min(title) AS title, count(DISTINCT project_slug) AS n FROM watchtower.lessons
                WHERE signature IS NOT NULL AND project_slug IS NOT NULL AND status NOT IN ('dismissed', 'superseded')
                GROUP BY signature HAVING count(DISTINCT project_slug) >= 3 ORDER BY count(DISTINCT project_slug) DESC LIMIT 5) x)
  );
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
