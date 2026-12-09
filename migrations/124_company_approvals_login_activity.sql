-- 124_company_approvals_login_activity.sql
-- While Quick Scheduling is being tested, a newly signed-up company must be
-- approved by a designated platform representative before anyone can enter
-- its workspace. Companies that already exist stay approved.
-- Login activity is company-scoped for owner review; unknown/ambiguous
-- attempts keep company_id/user_id NULL so they cannot leak into a workspace.

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'approved'
    CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  ADD COLUMN IF NOT EXISTS approval_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_decided_at timestamptz,
  ADD COLUMN IF NOT EXISTS approval_decided_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approval_decision_note text,
  ADD COLUMN IF NOT EXISTS account_status text NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'deactivated')),
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS deactivated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS reactivated_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS companies_approval_status_idx
  ON companies (approval_status, approval_requested_at);
CREATE INDEX IF NOT EXISTS companies_account_status_idx
  ON companies (account_status, deactivated_at);

ALTER TABLE institutions
  ADD COLUMN IF NOT EXISTS deactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS deactivated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reactivated_at timestamptz,
  ADD COLUMN IF NOT EXISTS reactivated_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS login_activity (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  attempted_email text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success', 'failure')),
  failure_reason text,
  source text NOT NULL DEFAULT 'login'
    CHECK (source IN ('login', 'invite_accept', 'branch_invite_accept', 'plan_approval_login')),
  ip_address text,
  user_agent text,
  browser text,
  os text,
  device_type text,
  device_label text,
  device_signature text,
  is_new_device boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS login_activity_company_created_idx
  ON login_activity (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS login_activity_user_created_idx
  ON login_activity (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS login_activity_user_device_idx
  ON login_activity (user_id, device_signature, created_at DESC)
  WHERE outcome = 'success';
CREATE INDEX IF NOT EXISTS login_activity_email_created_idx
  ON login_activity (lower(attempted_email), created_at DESC);
CREATE INDEX IF NOT EXISTS login_activity_created_idx
  ON login_activity (created_at);
