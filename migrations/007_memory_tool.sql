-- Watchtower — Memory-tool backend storage
--
-- Notes an agent writes through Anthropic's memory tool (memory_20250818,
-- /memories/notes/...). Content is redacted and checked before it is
-- stored. Notes stay notes: they are not promoted to lessons, because
-- self-written memory is what hurts in the benchmarks (SkillsBench v4,
-- REM). A person can still turn one into a lesson. BRIEF.md and
-- lessons/ are generated on read, not stored.
--
-- Idempotent. Requires 006_consolidation.sql.

CREATE TABLE IF NOT EXISTS watchtower.memory_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_slug TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL CHECK (path LIKE '/memories/notes/%'),
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT memory_files_path UNIQUE (project_slug, path)
);

DROP TRIGGER IF EXISTS trg_memory_files_updated_at ON watchtower.memory_files;
CREATE TRIGGER trg_memory_files_updated_at
  BEFORE UPDATE ON watchtower.memory_files
  FOR EACH ROW EXECUTE FUNCTION watchtower.touch_updated_at();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON ALL TABLES IN SCHEMA watchtower TO service_role;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
