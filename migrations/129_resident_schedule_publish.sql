-- 129_resident_schedule_publish.sql
-- Resident schedule page + Approve & publish (Deepika, 2026-12-26):
-- separate page inside Quick Scheduling, connected to the main
-- schedule on publish. Draft blocks gain a 'published' status so a
-- published year is remembered (double-publish cannot duplicate) and
-- who/when approved it is recorded. Publishing inserts real published
-- shifts; the main schedule's own draft/rotation logic is untouched.
ALTER TABLE residency_draft_blocks DROP CONSTRAINT IF EXISTS residency_draft_blocks_status_check;
ALTER TABLE residency_draft_blocks ADD CONSTRAINT residency_draft_blocks_status_check
  CHECK (status IN ('draft', 'published'));
ALTER TABLE residency_draft_blocks ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE residency_draft_blocks ADD COLUMN IF NOT EXISTS published_by uuid REFERENCES users(id) ON DELETE SET NULL;
