-- Residents per week per rotation (Deepika, 2026-12-28): autofill
-- must stagger residents, never put everyone on one rotation at once.
ALTER TABLE program_rules ADD COLUMN IF NOT EXISTS capacities_json jsonb NOT NULL DEFAULT '{}'::jsonb;
