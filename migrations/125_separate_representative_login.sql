-- 125_separate_representative_login.sql
-- The Quick Scheduling representative is a platform identity, not a user in
-- any customer company. The initial account deliberately has no password;
-- an operator generates a one-time setup link after deployment.

CREATE TABLE IF NOT EXISTS platform_representatives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text,
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS platform_representatives_email_lower_idx
  ON platform_representatives (lower(email));

CREATE TABLE IF NOT EXISTS platform_representative_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  representative_id uuid NOT NULL REFERENCES platform_representatives(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  purpose text NOT NULL CHECK (purpose IN ('setup', 'reset')),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_representative_tokens_rep_idx
  ON platform_representative_tokens (representative_id, created_at DESC);

INSERT INTO platform_representatives (email)
VALUES ('adityarander@gmail.com')
ON CONFLICT DO NOTHING;

ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS approval_decided_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approval_decided_by_email text,
  ADD COLUMN IF NOT EXISTS deactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deactivated_by_email text,
  ADD COLUMN IF NOT EXISTS reactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reactivated_by_email text;

ALTER TABLE institutions
  ADD COLUMN IF NOT EXISTS deactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS deactivated_by_email text,
  ADD COLUMN IF NOT EXISTS reactivated_by_representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reactivated_by_email text;

ALTER TABLE login_activity
  ADD COLUMN IF NOT EXISTS representative_id uuid
    REFERENCES platform_representatives(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS login_activity_representative_created_idx
  ON login_activity (representative_id, created_at DESC);

ALTER TABLE login_activity DROP CONSTRAINT IF EXISTS login_activity_source_check;
ALTER TABLE login_activity
  ADD CONSTRAINT login_activity_source_check
  CHECK (source IN ('login', 'invite_accept', 'branch_invite_accept', 'plan_approval_login', 'representative_login'));
