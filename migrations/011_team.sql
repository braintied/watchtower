-- Watchtower — Team scopes
--
-- One shared server, one token per person. What a person said and did
-- (sessions, transcripts, turns, the digest's ideas and plans, memory-tool
-- notes) is readable only by that person. Lessons are shared, behind an
-- evidence gate applied at read time (src/brain/team.ts): a lesson reaches
-- a teammate only if the owner approved it, the owner's own sessions back
-- it, or it was seen in sessions of at least two people. Agent-written
-- lessons are limited per person per day.
--
-- With no members, nothing changes: p_viewer is NULL and every filter
-- passes.
--
-- Idempotent. Requires 010_handoffs.sql.

CREATE TABLE IF NOT EXISTS watchtower.members (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

ALTER TABLE watchtower.coding_sessions ADD COLUMN IF NOT EXISTS member_id UUID REFERENCES watchtower.members(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_coding_sessions_member ON watchtower.coding_sessions (member_id);
-- The person whose agent first wrote a lesson directly (no session).
ALTER TABLE watchtower.lessons ADD COLUMN IF NOT EXISTS member_id UUID REFERENCES watchtower.members(id) ON DELETE SET NULL;
ALTER TABLE watchtower.lessons ADD COLUMN IF NOT EXISTS approved_by TEXT;

-- Memory-tool notes belong to a person.
ALTER TABLE watchtower.memory_files ADD COLUMN IF NOT EXISTS member_key TEXT NOT NULL DEFAULT 'owner';
ALTER TABLE watchtower.memory_files DROP CONSTRAINT IF EXISTS memory_files_path;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'memory_files_member_path') THEN
    ALTER TABLE watchtower.memory_files ADD CONSTRAINT memory_files_member_path UNIQUE (project_slug, member_key, path);
  END IF;
END $$;

-- NULL viewer: no filter (solo mode). 'owner': sessions with no member.
-- A member id: that member's sessions.
CREATE OR REPLACE FUNCTION watchtower.viewer_owns(p_member UUID, p_viewer TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT p_viewer IS NULL OR (p_viewer = 'owner' AND p_member IS NULL) OR p_member::text = p_viewer
$$;

-- Whose evidence backs each lesson: 'owner' or member ids.
CREATE OR REPLACE VIEW watchtower.lesson_sources AS
  SELECT l.id AS lesson_id,
         ARRAY(
           SELECT DISTINCT x FROM (
             SELECT coalesce(s.member_id::text, 'owner') AS x
               FROM watchtower.lesson_sightings ls JOIN watchtower.coding_sessions s ON s.id = ls.session_id
              WHERE ls.lesson_id = l.id
             UNION
             SELECT coalesce(l.member_id::text, 'owner') WHERE NOT EXISTS (SELECT 1 FROM watchtower.lesson_sightings ls2 WHERE ls2.lesson_id = l.id)
           ) y
         ) AS sources,
         l.approved_at
    FROM watchtower.lessons l;

DROP FUNCTION IF EXISTS watchtower.search_turns(TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, INT);
DROP FUNCTION IF EXISTS watchtower.turn_stats(TEXT, INT);
DROP FUNCTION IF EXISTS watchtower.digest(TEXT, INT);

CREATE OR REPLACE FUNCTION watchtower.search_turns(
  p_tsquery TEXT DEFAULT NULL,
  p_category TEXT DEFAULT NULL,
  p_project_slug TEXT DEFAULT NULL,
  p_role TEXT DEFAULT NULL,
  p_since TIMESTAMPTZ DEFAULT NULL,
  p_limit INT DEFAULT 50,
  p_viewer TEXT DEFAULT NULL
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
   WHERE watchtower.viewer_owns(s.member_id, p_viewer)
     AND (p_category IS NULL OR t.category = p_category OR p_category = ANY (t.categories))
     AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
     AND (p_role IS NULL OR t.role = p_role OR (p_role = 'agent' AND t.role <> 'user'))
     AND (p_since IS NULL OR coalesce(t.occurred_at, t.created_at) >= p_since)
     AND (coalesce(p_tsquery, '') = '' OR t.search @@ to_tsquery('simple', p_tsquery))
   ORDER BY rank DESC, coalesce(t.occurred_at, s.session_started_at, t.created_at) DESC, t.ordinal DESC
   LIMIT greatest(1, least(p_limit, 500));
$$;

CREATE OR REPLACE FUNCTION watchtower.turn_stats(
  p_project_slug TEXT DEFAULT NULL,
  p_days INT DEFAULT 30,
  p_viewer TEXT DEFAULT NULL
)
RETURNS TABLE (category TEXT, turns BIGINT, sessions BIGINT, last_at TIMESTAMPTZ)
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  SELECT t.category, count(*), count(DISTINCT t.session_id), max(coalesce(t.occurred_at, t.created_at))
    FROM watchtower.turns t
    JOIN watchtower.coding_sessions s ON s.id = t.session_id
   WHERE watchtower.viewer_owns(s.member_id, p_viewer)
     AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
     AND coalesce(t.occurred_at, t.created_at) >= now() - make_interval(days => greatest(1, p_days))
   GROUP BY t.category
   ORDER BY count(*) DESC;
$$;

CREATE OR REPLACE FUNCTION watchtower.digest(
  p_project_slug TEXT DEFAULT NULL,
  p_days INT DEFAULT 7,
  p_viewer TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path = watchtower, public, extensions
AS $$
  WITH w AS (SELECT now() - make_interval(days => greatest(1, p_days)) AS since),
  s AS (
    SELECT * FROM watchtower.coding_sessions, w
     WHERE coalesce(session_started_at, created_at) >= w.since
       AND watchtower.viewer_owns(member_id, p_viewer)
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
               SELECT t.category, count(*) n FROM watchtower.turns t JOIN watchtower.coding_sessions ts ON ts.id = t.session_id, w
                WHERE watchtower.viewer_owns(ts.member_id, p_viewer) AND coalesce(t.occurred_at, t.created_at) >= w.since
                  AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
                GROUP BY t.category) x),
    'ideas', (SELECT coalesce(jsonb_agg(jsonb_build_object('text', left(text, 300), 'at', at, 'source', source, 'project', project_slug) ORDER BY at DESC), '[]') FROM (
               SELECT t.text, coalesce(t.occurred_at, t.created_at) AS at, t.source, t.project_slug FROM watchtower.turns t JOIN watchtower.coding_sessions ts ON ts.id = t.session_id, w
                WHERE watchtower.viewer_owns(ts.member_id, p_viewer) AND t.role = 'user' AND (t.category = 'idea' OR 'idea' = ANY (t.categories))
                  AND coalesce(t.occurred_at, t.created_at) >= w.since
                  AND (p_project_slug IS NULL OR t.project_slug = p_project_slug)
                ORDER BY coalesce(t.occurred_at, t.created_at) DESC LIMIT 10) x),
    'plans', (SELECT coalesce(jsonb_agg(jsonb_build_object('text', left(text, 300), 'at', at, 'source', source, 'project', project_slug) ORDER BY at DESC), '[]') FROM (
               SELECT t.text, coalesce(t.occurred_at, t.created_at) AS at, t.source, t.project_slug FROM watchtower.turns t JOIN watchtower.coding_sessions ts ON ts.id = t.session_id, w
                WHERE watchtower.viewer_owns(ts.member_id, p_viewer) AND t.role = 'user' AND (t.category = 'planning' OR 'planning' = ANY (t.categories))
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
