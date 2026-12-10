-- 126_payment_activation.sql
-- Representative approval starts a 30-day trial with no card upfront.
-- Only companies approved under this flow are marked for payment
-- enforcement, so pre-existing companies do not suddenly deactivate from
-- old trial dates. Billing deactivation is tracked separately from
-- representative manual deactivation (account_status): payment can restore
-- the former, never the latter.

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS payment_enforcement_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS billing_plan text
    CHECK (billing_plan IS NULL OR billing_plan IN ('basic', 'standard', 'institutional')),
  ADD COLUMN IF NOT EXISTS billing_deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS billing_deactivation_reason text
    CHECK (billing_deactivation_reason IS NULL OR billing_deactivation_reason IN (
      'trial_expired', 'payment_failed', 'subscription_unpaid',
      'subscription_canceled', 'payment_action_required'
    )),
  ADD COLUMN IF NOT EXISTS billing_deactivation_source text,
  ADD COLUMN IF NOT EXISTS billing_restored_at timestamptz,
  ADD COLUMN IF NOT EXISTS billing_restoration_source text,
  ADD COLUMN IF NOT EXISTS billing_last_event_created_at timestamptz,
  ADD COLUMN IF NOT EXISTS billing_last_event_id text;

ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_billing_status_check;
ALTER TABLE companies
  ADD CONSTRAINT companies_billing_status_check
  CHECK (billing_status IN (
    'trial', 'active', 'past_due', 'payment_required',
    'read_only', 'suspended', 'canceled'
  ));

CREATE INDEX IF NOT EXISTS companies_payment_enforcement_idx
  ON companies (payment_enforcement_enabled, billing_status, trial_ends_at);
CREATE INDEX IF NOT EXISTS companies_billing_deactivated_idx
  ON companies (billing_deactivated_at)
  WHERE billing_deactivated_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  event_created_at timestamptz,
  company_id uuid REFERENCES companies(id) ON DELETE SET NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
