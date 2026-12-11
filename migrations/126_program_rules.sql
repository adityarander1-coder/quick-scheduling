-- 126_program_rules.sql
-- Residency program rules box + AI autofill (Deepika, 2026-12-10).
-- One rules row per company: plain-words rules, a structured weeks table
-- (weeks per rotation per PGY, per resident — equal within a PGY by
-- default), and explicit per-resident overrides (resident + rotation +
-- weeks + reason). Draft block schedules written by autofill live in
-- residency_draft_blocks with status 'draft'; nothing here publishes.
CREATE TABLE IF NOT EXISTS program_rules (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  plain_rules text NOT NULL DEFAULT '',
  weeks_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Block length per rotation (Deepika, 2026-12-10): some rotations
  -- are preferably filled in 4-week blocks — 1, 2 or 4 weeks per
  -- block, picked per rotation. The AI fills that rotation only in
  -- blocks of the chosen length. Clinic has NO min/max and NO block
  -- length here: clinic weeks come only from a clinic group's
  -- cadence, never from this table.
  block_lengths_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Rotations in these rules (Deepika, 2026-12-10): the director picks
  -- them FIRST from the company's shift types. Only selected rotations
  -- appear in the weeks table and are scheduled by autofill. Removing
  -- one only takes it out of these rules (its weeks are cleared) — it
  -- never deletes the shift type itself or past schedules.
  selected_rotations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  overrides_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS residency_draft_blocks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rotation_name text NOT NULL,
  pgy text NOT NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  weeks integer NOT NULL CHECK (weeks > 0),
  academic_year integer NOT NULL,
  -- Where this block came from (Deepika, 2026-12-10 — weeks already
  -- filled by Filling rotations are locked: Filling the blocks skips
  -- them and never overwrites them). 'rotation' = written by Filling
  -- rotations, 'block' = written by Filling the blocks, 'clinic' =
  -- a clinic week (cadence).
  source text NOT NULL DEFAULT 'block' CHECK (source IN ('rotation', 'block', 'clinic')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS residency_draft_blocks_company_idx
  ON residency_draft_blocks (company_id, academic_year, user_id);

-- End-of-run notification (Deepika, 2026-12-10): what was NOT
-- possible in a fill/draft run — rotations that could not be filled,
-- minimums that could not be met, weeks left empty, 4-week blocks
-- that had to be interrupted, residents who could not be placed, and
-- WHO missed out on a rotation (resident + rotation + reason). One
-- notice per company per academic year, kept with the draft until the
-- draft is approved or discarded (clearing the year's drafts clears
-- its notice too).
CREATE TABLE IF NOT EXISTS residency_draft_notices (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  academic_year integer NOT NULL,
  items_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, academic_year)
);

-- Clinic groups (Deepika, 2026-12-10): residents belong to named
-- clinic groups who do clinic together. A whole group is added in
-- one go — pick the group, or pick several residents at once and save
-- them as a group — never one resident at a time. Autofill schedules
-- clinic by group, so group members share the same clinic weeks.
CREATE TABLE IF NOT EXISTS clinic_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name text NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Case-insensitive group names per company (a table-level UNIQUE
-- constraint cannot hold an expression — this unique index does).
CREATE UNIQUE INDEX IF NOT EXISTS clinic_groups_company_name_idx
  ON clinic_groups (company_id, lower(name));

CREATE TABLE IF NOT EXISTS clinic_group_members (
  group_id uuid NOT NULL REFERENCES clinic_groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE INDEX IF NOT EXISTS clinic_group_members_user_idx
  ON clinic_group_members (user_id);
