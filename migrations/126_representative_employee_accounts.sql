-- 126_representative_employee_accounts.sql
-- Representative employee accounts: multiple platform representatives with
-- the same powers in v1. Audit fields for deactivation/reactivation and
-- who created each account. No change to customer login, billing, or pricing.

ALTER TABLE platform_representatives
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS deactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deactivated_by_email text,
  ADD COLUMN IF NOT EXISTS reactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS reactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reactivated_by_email text,
  ADD COLUMN IF NOT EXISTS created_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS created_by_email text;

CREATE INDEX IF NOT EXISTS platform_representatives_active_idx
  ON platform_representatives (is_active) WHERE is_active = true;
