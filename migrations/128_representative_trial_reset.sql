-- 128_representative_trial_reset.sql
-- Representative trial reset (Deepika, 2026-12-26): a Quick Scheduling
-- representative can reset a company's billing to a fresh 30-day trial from
-- Company accounts, so test companies never block on an expired trial.
-- Companies with a Stripe subscription are refused in code, never reset.
-- Audit columns follow the deactivated/reactivated representative pattern.

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS trial_reset_at timestamptz,
  ADD COLUMN IF NOT EXISTS trial_reset_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS trial_reset_by_email text;
