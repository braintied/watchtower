-- Watchtower — Consolidation proposals
--
-- Near-duplicate lessons ("Raising the timeout did not work" in five
-- sessions, worded five ways) dilute recall and the evidence count. The
-- consolidator proposes merges; nothing changes until a person applies
-- one. Applying moves the evidence (sightings) to the kept lesson and
-- marks the others superseded: nothing is deleted, so a merge can be
-- undone by reopening the superseded lesson.
--
-- This follows the immutable-input pattern of Anthropic's Managed Agents
-- dreams (a new proposal, the original untouched until a reviewer acts).
--
-- Idempotent. Requires 005_measurement.sql.

CREATE TABLE IF NOT EXISTS watchtower.lesson_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL DEFAULT 'merge' CHECK (kind IN ('merge')),
  project_slug TEXT,
  target_id UUID NOT NULL REFERENCES watchtower.lessons(id) ON DELETE CASCADE,
  source_ids UUID[] NOT NULL,
  similarity REAL NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'applied', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  CONSTRAINT lesson_proposals_unique UNIQUE (target_id, source_ids)
);
CREATE INDEX IF NOT EXISTS idx_lesson_proposals_status ON watchtower.lesson_proposals (status, project_slug);

-- Apply one merge proposal. Returns the kept lesson's id.
CREATE OR REPLACE FUNCTION watchtower.apply_merge(p_proposal_id UUID)
RETURNS UUID
LANGUAGE plpgsql
SET search_path = watchtower, public, extensions
AS $$
DECLARE
  p watchtower.lesson_proposals%ROWTYPE;
  t watchtower.lessons%ROWTYPE;
  s watchtower.lessons%ROWTYPE;
BEGIN
  SELECT * INTO p FROM watchtower.lesson_proposals WHERE id = p_proposal_id FOR UPDATE;
  IF p.id IS NULL THEN RAISE EXCEPTION 'no proposal %', p_proposal_id; END IF;
  IF p.status <> 'proposed' THEN RAISE EXCEPTION 'proposal % is already %', p_proposal_id, p.status; END IF;
  SELECT * INTO t FROM watchtower.lessons WHERE id = p.target_id FOR UPDATE;
  IF t.status IN ('dismissed', 'superseded') THEN RAISE EXCEPTION 'the kept lesson is %', t.status; END IF;

  FOR s IN SELECT * FROM watchtower.lessons WHERE id = ANY (p.source_ids) AND status NOT IN ('dismissed', 'superseded') FOR UPDATE
  LOOP
    -- Cross-project merges are never proposed; refuse them here too.
    IF s.project_slug IS DISTINCT FROM t.project_slug THEN
      RAISE EXCEPTION 'refusing to merge across projects';
    END IF;
    INSERT INTO watchtower.lesson_sightings (lesson_id, session_id, status, excerpt, seen_at)
    SELECT t.id, ls.session_id, ls.status, ls.excerpt, ls.seen_at
      FROM watchtower.lesson_sightings ls WHERE ls.lesson_id = s.id
    ON CONFLICT (lesson_id, session_id) DO NOTHING;
    UPDATE watchtower.lessons SET
      files = (SELECT coalesce(array_agg(DISTINCT f), '{}') FROM (SELECT unnest(t.files || s.files) AS f LIMIT 20) x),
      resolution = coalesce(t.resolution, s.resolution),
      attempted = coalesce(t.attempted, s.attempted),
      status = CASE WHEN t.status = 'open' AND s.status = 'resolved' AND s.last_seen_at > t.last_seen_at THEN 'resolved' ELSE t.status END,
      first_seen_at = least(t.first_seen_at, s.first_seen_at),
      last_seen_at = greatest(t.last_seen_at, s.last_seen_at),
      confidence = greatest(t.confidence, s.confidence)
    WHERE id = t.id
    RETURNING * INTO t;
    UPDATE watchtower.lessons SET status = 'superseded', superseded_by = t.id,
      metadata = metadata || jsonb_build_object('merged_by_proposal', p.id)
    WHERE id = s.id;
  END LOOP;

  UPDATE watchtower.lessons SET session_count = (SELECT count(*) FROM watchtower.lesson_sightings WHERE lesson_id = t.id)
   WHERE id = t.id;
  UPDATE watchtower.lesson_proposals SET status = 'applied', decided_at = now() WHERE id = p.id;
  RETURN t.id;
END;
$$;

-- record_lessons, now following merges (otherwise as in 004).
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

    -- A merged-away lesson's fingerprint can still recur: its evidence
    -- belongs to the lesson it was merged into.
    SELECT CASE WHEN l2.status = 'superseded' AND l2.superseded_by IS NOT NULL THEN l2.superseded_by ELSE l2.id END
      INTO v_id FROM watchtower.lessons l2 WHERE l2.id = v_id;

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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
