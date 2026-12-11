// routes/auth.ts — /api/auth/* endpoints per API_CONTRACT.md.
// Session regenerate is used on login/signup (session-fixation protection).
// Password-reset tokens are crypto.randomBytes(32) hex; only SHA-256 hashes are stored.

import { Router, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { query } from '../db';
import { requireAuth, requireRole, Role } from '../middleware/auth';
import { splitName, joinName } from '../util/names';
import { getDepartmentAccess, DepartmentAccess } from '../util/departmentAccess';
import { getBranchLink } from '../util/institutions';
import {
  companyApprovalBlockedMessage,
  getCompanyAccessStatus,
  notifyRepresentativesOfPendingCompany,
  recordLoginActivity,
} from '../util/loginActivity.js';
import {
  createRepresentativeSetupToken,
  findRepresentativeByEmail,
  hashRepresentativeToken,
  representativeActor,
  requirePlatformRepresentative,
} from '../util/representative.js';
import { notify } from '../util/notify.js';

const router = Router();

const BCRYPT_COST = 12;
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isDev = () => process.env.DEV_MODE === 'true';

const jsonLimit = (max: number) =>
  rateLimit({
    windowMs: 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
    },
  });

export const signupLimiter = jsonLimit(5);
export const loginLimiter = jsonLimit(10);
export const resetRequestLimiter = jsonLimit(5);

interface DbUser {
  id: string;
  company_id: string;
  first_name: string;
  last_name: string;
  name: string;
  nickname: string | null;
  email: string;
  phone: string | null;
  department_id: string | null;
  job_role: string | null;
  end_date: string | null;
  is_active: boolean;
  password_hash: string;
  role: Role;
}

interface DbCompany {
  id: string;
  name: string;
}

function publicUser(u: {
  id: string;
  first_name?: string | null;
  last_name?: string | null;
  name: string;
  nickname?: string | null;
  email: string;
  phone?: string | null;
  department_id?: string | null;
  job_role?: string | null;
  job_role_id?: string | null;
  end_date?: string | null;
  is_active?: boolean;
  role: string;
}) {
  const first = u.first_name ?? '';
  const last = u.last_name ?? '';
  const display = [first, last].filter(Boolean).join(' ') || u.name;
  return {
    id: u.id,
    firstName: first,
    lastName: last,
    name: display,
    nickname: u.nickname ?? null,
    email: u.email,
    altEmail: (u as any).alt_email ?? null,
    phone: u.phone ?? null,
    departmentId: u.department_id ?? null,
    jobRole: u.job_role ?? null,
    jobRoleId: u.job_role_id ?? null,
    endDate: toDateStr(u.end_date),
    isActive: u.is_active ?? true,
    role: u.role,
    profileColor: (u as any).profile_color ?? null,
  };
}

/** PGlite returns `date` columns as Date objects (UTC midnight); pg returns strings. */
function toDateStr(v: any): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  return null;
}

// Strict password policy: >=8 chars, 1 uppercase, 1 digit, 1 special char.
const PASSWORD_RULE_MSG =
  'Password must be at least 8 characters and include one capital letter, one number, and one special character.';
export function passwordPolicyError(pw: unknown): string | null {
  const s = String(pw ?? '');
  if (s.length < 8) return PASSWORD_RULE_MSG;
  if (!/[A-Z]/.test(s)) return PASSWORD_RULE_MSG;
  if (!/[0-9]/.test(s)) return PASSWORD_RULE_MSG;
  if (!/[^A-Za-z0-9]/.test(s)) return PASSWORD_RULE_MSG;
  return null;
}

export function setSession(req: Request, userId: string, companyId: string, role: Role): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      req.session.companyId = companyId;
      req.session.role = role;
      req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
    });
  });
}

export function setRepresentativeSession(req: Request, representativeId: string, email: string): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.representativeId = representativeId;
      req.session.representativeEmail = email;
      req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve()));
    });
  });
}

async function loadUserAndCompany(userId: string) {
  const { rows } = await query<DbUser & { company_name: string; approval_status: string; account_status: string }>(
    `SELECT u.id, u.company_id, u.first_name, u.last_name, u.name, u.nickname, u.email, u.alt_email, u.phone, u.department_id,
            u.job_role, u.job_role_id, u.end_date, u.is_active, u.role, u.profile_color, c.name AS company_name,
            COALESCE(c.approval_status, 'approved') AS approval_status,
            COALESCE(c.account_status, 'active') AS account_status
     FROM users u JOIN companies c ON c.id = u.company_id
     WHERE u.id = $1`,
    [userId]
  );
  if (!rows.length) return null;
  const u = rows[0];
  return {
    user: publicUser(u),
    company: { id: u.company_id, name: u.company_name, approvalStatus: u.approval_status, accountStatus: u.account_status },
  };
}

// POST /api/auth/signup — creates a pending company + first owner user.
// While testing, a Quick Scheduling representative must approve the company
// before anyone can enter it, so signup deliberately starts no session and
// does not start the trial clock.
router.post('/signup', signupLimiter, async (req: Request, res: Response) => {
  try {
    const { companyName, contactName, email, password, industry } = req.body ?? {};
    if (!companyName || !contactName || !email || !password) {
      res.status(400).json({ error: 'Company name, contact name, email, and password are required.' });
      return;
    }
    const cleanEmail = String(email).trim();
    if (!EMAIL_RE.test(cleanEmail)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    const pwErr = passwordPolicyError(password);
    if (pwErr) {
      res.status(400).json({ error: pwErr });
      return;
    }

    const existing = await query('SELECT id FROM users WHERE lower(email) = lower($1)', [cleanEmail]);
    if (existing.rowCount > 0) {
      res.status(409).json({ error: 'An account with that email already exists.' });
      return;
    }

    const passwordHash = await bcrypt.hash(String(password), BCRYPT_COST);
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const nameSplit = splitName(contactName);

    const validIndustries = ['hospital', 'restaurant', 'retail', 'warehouse', 'other'];
    const cleanIndustry = validIndustries.includes(String(industry)) ? String(industry) : 'other';

    await query(
      `INSERT INTO companies
         (id, name, billing_status, trial_ends_at, industry, approval_status, approval_requested_at)
       VALUES ($1, $2, 'trial', NULL, $3, 'pending', now())`,
      [companyId, String(companyName).trim(), cleanIndustry]
    );
    await query(
      `INSERT INTO users (id, company_id, first_name, last_name, name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'owner')`,
      [
        userId,
        companyId,
        nameSplit.first,
        nameSplit.last,
        joinName(nameSplit.first, nameSplit.last),
        cleanEmail,
        passwordHash,
      ]
    );
    // Every new company starts with one default "Calendars" dashboard.
    await query(
      'INSERT INTO dashboards (company_id, name, created_by) VALUES ($1, $2, $3)',
      [companyId, 'Calendars', userId]
    );

    await notifyRepresentativesOfPendingCompany({
      companyId,
      companyName: String(companyName).trim(),
      contactName: joinName(nameSplit.first, nameSplit.last),
      contactEmail: cleanEmail,
    });

    res.status(201).json({
      ok: true,
      approvalStatus: 'pending',
      message:
        'Your company is waiting for approval from a Quick Scheduling representative. You will be able to sign in after it is approved.',
      company: { id: companyId, name: String(companyName).trim(), approvalStatus: 'pending' },
    });
  } catch (err) {
    console.error('[auth] signup failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/signup-institutional — the Institutional plan signup
// (Deepika, 2026-11-08; mock = institutional-signup-mock.html). SHORT field
// set only: the fork (new institution vs branch joining), institution
// legal name, branch name, branch address + timezone, the signup person's
// name/title/email + password, declared branch size, bill-to + AP email.
// - mode 'new': creates the institution + this company as its MAIN branch.
// - mode 'joining': creates this company standalone AND a join request
//   naming the institution — an institution admin must approve before
//   anything links (no silent link).
// Kickoff items (PO, tax certificate) are deliberately NOT fields here.
// Billing fields are data only — no invoicing engine in this build.
router.post('/signup-institutional', signupLimiter, async (req: Request, res: Response) => {
  try {
    const b = req.body ?? {};
    const mode = b.mode === 'joining' ? 'joining' : 'new';
    const institutionName = String(b.institutionName || '').trim();
    const branchName = String(b.branchName || '').trim();
    const contactName = String(b.contactName || '').trim();
    const title = String(b.title || '').trim();
    const email = String(b.email || '').trim();
    const password = b.password;
    if (!institutionName || !branchName || !contactName || !email || !password) {
      res.status(400).json({ error: 'Institution name, branch name, your name, email, and password are required.' });
      return;
    }
    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    const apEmail = String(b.apEmail || '').trim();
    if (apEmail && !EMAIL_RE.test(apEmail)) {
      res.status(400).json({ error: 'Please enter a valid billing (AP) email address.' });
      return;
    }
    const pwErr = passwordPolicyError(password);
    if (pwErr) {
      res.status(400).json({ error: pwErr });
      return;
    }
    const existing = await query('SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
    if (existing.rowCount > 0) {
      res.status(409).json({ error: 'An account with that email already exists.' });
      return;
    }
    const billTo = b.billTo === 'branch' ? 'branch' : 'parent';
    const declaredDepartments = Number.isFinite(+b.declaredDepartments) && +b.declaredDepartments > 0
      ? Math.floor(+b.declaredDepartments) : null;
    const declaredEmployees = Number.isFinite(+b.declaredEmployees) && +b.declaredEmployees > 0
      ? Math.floor(+b.declaredEmployees) : null;

    const passwordHash = await bcrypt.hash(String(password), BCRYPT_COST);
    const companyId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const nameSplit = splitName(contactName);

    await query(
      `INSERT INTO companies
         (id, name, billing_status, trial_ends_at, industry, address, timezone,
          approval_status, approval_requested_at)
       VALUES ($1, $2, 'trial', NULL, 'hospital', $3, $4, 'pending', now())`,
      [companyId, branchName,
       String(b.address || '').trim() || null, String(b.timezone || '').trim() || null]
    );
    await query(
      `INSERT INTO users (id, company_id, first_name, last_name, name, email, password_hash, role, title)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'owner', $8)`,
      [userId, companyId, nameSplit.first, nameSplit.last,
       joinName(nameSplit.first, nameSplit.last), email, passwordHash, title || null]
    );
    await query(
      'INSERT INTO dashboards (company_id, name, created_by) VALUES ($1, $2, $3)',
      [companyId, 'Calendars', userId]
    );

    let institution: { id: string; legalName: string } | null = null;
    let joinRequest: { id: string; matched: boolean } | null = null;
    if (mode === 'new') {
      const institutionId = crypto.randomUUID();
      await query(
        `INSERT INTO institutions (id, legal_name, bill_to, ap_email, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [institutionId, institutionName, billTo, apEmail || null, userId]
      );
      await query(
        `INSERT INTO institution_branches (id, institution_id, company_id, kind, declared_departments, declared_employees)
         VALUES ($1, $2, $3, 'main', $4, $5)`,
        [crypto.randomUUID(), institutionId, companyId, declaredDepartments, declaredEmployees]
      );
      institution = { id: institutionId, legalName: institutionName };
    } else {
      // Joining: resolve the institution by legal name; the request is the
      // deliverable either way — admins see it when matched.
      const { rows: irows } = await query(
        'SELECT id FROM institutions WHERE lower(legal_name) = lower($1) LIMIT 1',
        [institutionName]
      );
      const { rows: jr } = await query(
        `INSERT INTO institution_join_requests
           (id, institution_id, institution_name, requesting_company_id, requester_user_id, requester_email, bill_to, ap_email)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [crypto.randomUUID(), irows.length ? irows[0].id : null, institutionName, companyId, userId, email, billTo, apEmail || null]
      );
      joinRequest = { id: jr[0].id, matched: irows.length > 0 };
      if (irows.length) {
        const { notifyInstitutionAdmins } = await import('../util/institutions.js');
        await notifyInstitutionAdmins(irows[0].id, {
          title: 'Branch join request',
          body: `${branchName} signed up and asked to join ${institutionName} as a branch. Review it in Settings → Branches.`,
          link: '/app.html',
        });
      }
    }

    await notifyRepresentativesOfPendingCompany({
      companyId,
      companyName: branchName,
      contactName: joinName(nameSplit.first, nameSplit.last),
      contactEmail: email,
    });
    res.status(201).json({
      ok: true,
      approvalStatus: 'pending',
      message:
        'Your company is waiting for approval from a Quick Scheduling representative. You will be able to sign in after it is approved.',
      company: { id: companyId, name: branchName, approvalStatus: 'pending' },
      institution,
      joinRequest,
    });
  } catch (err) {
    console.error('[auth] institutional signup failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/login — same 401 message for unknown email or wrong password.
router.post('/login', loginLimiter, async (req: Request, res: Response) => {
  try {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      await recordLoginActivity(req, {
        attemptedEmail: String(email || ''),
        outcome: 'failure',
        failureReason: 'missing_credentials',
      });
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }
    const cleanEmail = String(email).trim();
    const representative = await findRepresentativeByEmail(cleanEmail);
    if (representative?.is_active && representative.password_hash) {
      const representativeMatches = await bcrypt.compare(String(password), representative.password_hash);
      if (representativeMatches) {
        await setRepresentativeSession(req, representative.id, representative.email);
        await query(
          'UPDATE platform_representatives SET last_login_at = now(), updated_at = now() WHERE id = $1',
          [representative.id]
        );
        await recordLoginActivity(req, {
          representativeId: representative.id,
          attemptedEmail: cleanEmail,
          outcome: 'success',
          source: 'representative_login',
        });
        res.json({
          representative: { id: representative.id, email: representative.email },
          redirectTo: '/representative.html',
        });
        return;
      }
    }
    const { rows } = await query<DbUser & { company_name: string; approval_status: string; account_status: string }>(
      `SELECT u.*, c.name AS company_name,
              COALESCE(c.approval_status, 'approved') AS approval_status,
              COALESCE(c.account_status, 'active') AS account_status
       FROM users u JOIN companies c ON c.id = u.company_id
       WHERE lower(u.email) = lower($1)`,
      [cleanEmail]
    );
    const bad = () => res.status(401).json({ error: 'Email or password is incorrect.' });
    if (!rows.length) {
      await recordLoginActivity(req, {
        representativeId: representative?.id || null,
        attemptedEmail: cleanEmail,
        outcome: 'failure',
        failureReason: representative ? 'invalid_password' : 'unknown_email',
        source: representative ? 'representative_login' : 'login',
      });
      bad();
      return;
    }
    // The same email can exist in multiple companies (a multi-workspace owner).
    // Check the password against every row and prefer the owner account, so the
    // owner always lands in their owner workspace instead of an arbitrary row.
    const matches: (DbUser & { company_name: string; approval_status: string; account_status: string })[] = [];
    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop
      if (await bcrypt.compare(String(password), row.password_hash)) matches.push(row);
    }
    if (!matches.length) {
      // Attribute a wrong-password attempt only when the email resolves to
      // exactly one account. Unknown/ambiguous attempts stay company-less
      // so they cannot leak into the wrong owner's Login activity.
      const only = rows.length === 1 ? rows[0] : null;
      if (representative) {
        await recordLoginActivity(req, {
          representativeId: representative.id,
          attemptedEmail: cleanEmail,
          outcome: 'failure',
          failureReason: 'invalid_password',
          source: 'representative_login',
        });
      }
      await recordLoginActivity(req, {
        companyId: only?.company_id || null,
        userId: only?.id || null,
        userName: only?.name || null,
        attemptedEmail: cleanEmail,
        outcome: 'failure',
        failureReason: only ? 'invalid_password' : 'ambiguous_account',
      });
      bad();
      return;
    }
    const roleRank = (r: string) => (r === 'owner' ? 0 : r === 'scheduler' ? 1 : 2);
    matches.sort((a, b) => {
      const activeDiff = Number(b.is_active ?? true) - Number(a.is_active ?? true);
      if (activeDiff) return activeDiff;
      const approvalDiff =
        Number(b.approval_status === 'approved' && b.account_status === 'active') -
        Number(a.approval_status === 'approved' && a.account_status === 'active');
      if (approvalDiff) return approvalDiff;
      return roleRank(a.role) - roleRank(b.role);
    });
    const user = matches[0];
    if (!user.is_active) {
      await recordLoginActivity(req, {
        companyId: user.company_id,
        userId: user.id,
        userName: user.name,
        attemptedEmail: cleanEmail,
        outcome: 'failure',
        failureReason: 'account_inactive',
      });
      res.status(401).json({ error: 'This account has been deactivated. Contact your administrator.' });
      return;
    }
    if (user.approval_status !== 'approved' || user.account_status === 'deactivated') {
      const accessStatus = user.account_status === 'deactivated' ? 'deactivated' : user.approval_status;
      await recordLoginActivity(req, {
        companyId: user.company_id,
        userId: user.id,
        userName: user.name,
        attemptedEmail: cleanEmail,
        outcome: 'failure',
        failureReason: accessStatus === 'deactivated' ? 'company_deactivated' : accessStatus === 'rejected' ? 'company_rejected' : 'company_pending',
      });
      res.status(403).json({
        error: companyApprovalBlockedMessage(accessStatus as 'pending' | 'rejected' | 'deactivated'),
        approvalStatus: accessStatus,
        accountStatus: user.account_status,
      });
      return;
    }
    await setSession(req, user.id, user.company_id, user.role);
    await recordLoginActivity(req, {
      companyId: user.company_id,
      userId: user.id,
      userName: user.name,
      attemptedEmail: cleanEmail,
      outcome: 'success',
    });
    res.json({
      user: publicUser(user),
      company: { id: user.company_id, name: user.company_name, approvalStatus: user.approval_status, accountStatus: user.account_status },
      redirectTo: '/app.html',
    });
  } catch (err) {
    console.error('[auth] login failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/logout — destroys the session.
router.post('/logout', (req: Request, res: Response) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('[auth] logout failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
      return;
    }
    res.clearCookie('qs.sid');
    res.json({ ok: true });
  });
});

// POST /api/auth/change-password — signed-in users change their own
// password (My Settings). Verifies the current password first, then
// revokes that user's other sessions while keeping this session usable.
router.post('/change-password', requireAuth, async (req: Request, res: Response) => {
  try {
    const approvalStatus = await getCompanyAccessStatus(req.session.companyId!);
    if (approvalStatus && approvalStatus !== 'approved') {
      res.status(403).json({
        error: companyApprovalBlockedMessage(approvalStatus),
        approvalStatus,
      });
      return;
    }
    const userId = req.session.userId!;
    const { currentPassword, newPassword } = req.body ?? {};
    if (!currentPassword || !newPassword) {
      res.status(400).json({ error: 'Enter your current password and a new password.' });
      return;
    }
    const policyError = passwordPolicyError(newPassword);
    if (policyError) {
      res.status(400).json({ error: policyError });
      return;
    }
    const { rows } = await query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!rows.length) {
      res.status(401).json({ error: 'You are not signed in.' });
      return;
    }
    const ok = rows[0].password_hash ? await bcrypt.compare(String(currentPassword), rows[0].password_hash) : false;
    if (!ok) {
      res.status(400).json({ error: 'Your current password is not correct.' });
      return;
    }
    const hash = await bcrypt.hash(String(newPassword), 12);
    await query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
    // A shared-login user who is already signed in elsewhere must not stay
    // in after the password rotates. Sessions are DB-backed; delete every
    // session for this user except the one making this change.
    await query(
      `DELETE FROM sessions WHERE sess ->> 'userId' = $1 AND sid <> $2`,
      [userId, req.sessionID]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[auth] change password failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/me — current session user, or 401.
// Includes departmentAccess for department scoping:
// - owner: { edit: 'all', view: 'all' } (owner bypasses department checks).
// - scheduler/employee: { edit: string[], view: string[] } (department UUIDs;
//   edit ids are also in view). Employees are not department-scoped on reads.
router.get('/me', requireAuth, async (req: Request, res: Response) => {
  try {
    const data = await loadUserAndCompany(req.session.userId!);
    if (!data) {
      res.status(401).json({ error: 'You are not signed in.' });
      return;
    }
    let departmentAccess: DepartmentAccess | { edit: 'all'; view: 'all' };
    if (req.session.role === 'owner') {
      departmentAccess = { edit: 'all', view: 'all' };
    } else {
      departmentAccess = await getDepartmentAccess(req.session.userId!, req.session.companyId!);
    }
    // Institution context (2026-11-08): which institution this company
    // belongs to, and — while an institution admin views a branch —
    // where home is. Null for standalone companies. While viewing a
    // branch, `company` reports the VIEWED branch (the header should
    // name the branch on screen); the user record stays the admin's own.
    let institutionContext: any = null;
    let companyOut = data.company;
    const link = await getBranchLink(req.session.companyId!);
    if (link) {
      institutionContext = {
        institutionId: link.institutionId,
        institutionName: link.legalName,
        kind: link.kind,
        viewing: !!req.session.homeCompanyId,
        homeCompanyName: null as string | null,
      };
      if (req.session.homeCompanyId) {
        const { rows } = await query('SELECT name FROM companies WHERE id = $1', [req.session.homeCompanyId]);
        institutionContext.homeCompanyName = rows[0]?.name || null;
        const { rows: vrows } = await query(
          `SELECT id, name, COALESCE(approval_status, 'approved') AS approval_status,
                    COALESCE(account_status, 'active') AS account_status
             FROM companies WHERE id = $1`,
          [req.session.companyId!]
        );
        if (vrows.length) {
          companyOut = {
            id: vrows[0].id,
            name: vrows[0].name,
            approvalStatus: vrows[0].approval_status,
            accountStatus: vrows[0].account_status,
          };
        }
      }
    }
    res.json({ ...data, company: companyOut, departmentAccess, institutionContext });
  } catch (err) {
    console.error('[auth] me failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/login-activity — owner-only, own company only.
router.get('/login-activity', requireRole('owner'), async (req: Request, res: Response) => {
  try {
    const approvalStatus = await getCompanyAccessStatus(req.session.companyId!);
    if (approvalStatus && approvalStatus !== 'approved') {
      res.status(403).json({
        error: companyApprovalBlockedMessage(approvalStatus),
        approvalStatus,
      });
      return;
    }
    const requestedLimit = Number(req.query.limit || 100);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(200, Math.max(1, Math.floor(requestedLimit)))
      : 100;
    const { rows } = await query(
      `SELECT la.id, la.attempted_email AS "attemptedEmail", la.outcome,
              la.failure_reason AS "failureReason", la.source,
              la.ip_address AS "ipAddress", la.browser, la.os,
              la.device_type AS "deviceType", la.device_label AS "deviceLabel",
              la.is_new_device AS "isNewDevice", la.created_at AS "createdAt",
              u.id AS "userId", u.name AS "userName", u.email AS "userEmail", u.role AS "userRole"
         FROM login_activity la
         LEFT JOIN users u ON u.id = la.user_id
        WHERE la.company_id = $1
        ORDER BY la.created_at DESC
        LIMIT $2`,
      [req.session.companyId!, limit]
    );
    res.json({ ok: true, activity: rows });
  } catch (err) {
    console.error('[auth] login activity failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/representative/me — separate platform identity only.
router.get('/representative/me', requirePlatformRepresentative, async (req: Request, res: Response) => {
  const actor = representativeActor(req);
  res.json({ ok: true, representative: actor, redirectTo: '/representative.html' });
});

// POST /api/auth/representative/change-password — representative only;
// revokes every other representative session.
router.post(
  '/representative/change-password',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      const actor = representativeActor(req);
      const { currentPassword, newPassword, confirmPassword } = req.body ?? {};
      if (!currentPassword || !newPassword || !confirmPassword) {
        res.status(400).json({ error: 'Enter your current password and the new password twice.' });
        return;
      }
      if (String(newPassword) !== String(confirmPassword)) {
        res.status(400).json({ error: 'The new passwords do not match.' });
        return;
      }
      const policyError = passwordPolicyError(newPassword);
      if (policyError) {
        res.status(400).json({ error: policyError });
        return;
      }
      const { rows } = await query(
        'SELECT password_hash FROM platform_representatives WHERE id = $1 AND is_active = true',
        [actor.id]
      );
      if (!rows.length || !rows[0].password_hash ||
          !(await bcrypt.compare(String(currentPassword), rows[0].password_hash))) {
        res.status(400).json({ error: 'Your current password is not correct.' });
        return;
      }
      const hash = await bcrypt.hash(String(newPassword), BCRYPT_COST);
      await query(
        'UPDATE platform_representatives SET password_hash = $1, updated_at = now() WHERE id = $2',
        [hash, actor.id]
      );
      await query(
        `DELETE FROM sessions WHERE sess ->> 'representativeId' = $1 AND sid <> $2`,
        [actor.id, req.sessionID]
      );
      res.json({ ok: true });
    } catch (err) {
      console.error('[auth] representative change password failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// GET /api/auth/representative/accounts — representative only; lists every
// platform representative (no password hashes). Status is derived:
// 'deactivated' | 'setup_pending' (no password yet) | 'active'.
router.get(
  '/representative/accounts',
  requirePlatformRepresentative,
  async (_req: Request, res: Response) => {
    try {
      const { rows } = await query(
        `SELECT id, email, password_hash, is_active, last_login_at, created_at,
                deactivated_at, deactivated_by_email, reactivated_at, reactivated_by_email,
                created_by_email
           FROM platform_representatives
          ORDER BY created_at ASC`
      );
      res.json({
        ok: true,
        representatives: rows.map((r: any) => ({
          id: r.id,
          email: r.email,
          isActive: r.is_active,
          hasPassword: !!r.password_hash,
          status: !r.is_active ? 'deactivated' : r.password_hash ? 'active' : 'setup_pending',
          lastLoginAt: r.last_login_at,
          createdAt: r.created_at,
          deactivatedAt: r.deactivated_at,
          deactivatedByEmail: r.deactivated_by_email,
          reactivatedAt: r.reactivated_at,
          reactivatedByEmail: r.reactivated_by_email,
          createdByEmail: r.created_by_email,
        })),
      });
    } catch (err) {
      console.error('[auth] list representative accounts failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// POST /api/auth/representative/accounts — representative only; adds another
// representative employee by email and returns a one-time setup link for
// them. Same powers for every representative in v1. The setup URL is
// returned only to an authenticated representative (who can already manage
// these accounts); it is never logged.
router.post(
  '/representative/accounts',
  requirePlatformRepresentative,
  loginLimiter,
  async (req: Request, res: Response) => {
    try {
      const actor = representativeActor(req);
      const email = String(req.body?.email || '').trim();
      if (!EMAIL_RE.test(email)) {
        res.status(400).json({ error: 'Enter a valid email address.' });
        return;
      }
      const existing = await findRepresentativeByEmail(email);
      if (existing) {
        res.status(409).json({ error: 'A representative account already exists for that email.' });
        return;
      }
      const { rows } = await query(
        `INSERT INTO platform_representatives (email, created_by_representative_id, created_by_email)
         VALUES ($1, $2, $3)
         RETURNING id, email, is_active, last_login_at, created_at`,
        [email, actor.id, actor.email]
      );
      const created = rows[0];
      const { token, expiresAt } = await createRepresentativeSetupToken(created.id, 'setup');
      const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      res.status(201).json({
        ok: true,
        representative: {
          id: created.id,
          email: created.email,
          isActive: created.is_active,
          hasPassword: false,
          status: 'setup_pending',
          lastLoginAt: created.last_login_at,
          createdAt: created.created_at,
          createdByEmail: actor.email,
        },
        setupUrl: `${base}/representative-setup.html?token=${token}`,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (err) {
      console.error('[auth] create representative account failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// POST /api/auth/representative/accounts/:id/resend-setup — representative
// only; generates a fresh one-time setup/reset link, superseding unused
// earlier links for that representative.
router.post(
  '/representative/accounts/:id/resend-setup',
  requirePlatformRepresentative,
  loginLimiter,
  async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        res.status(404).json({ error: 'Representative account not found.' });
        return;
      }
      const { rows } = await query(
        'SELECT id, email, password_hash, is_active FROM platform_representatives WHERE id = $1',
        [id]
      );
      if (!rows.length) {
        res.status(404).json({ error: 'Representative account not found.' });
        return;
      }
      const target = rows[0];
      if (!target.is_active) {
        res.status(400).json({ error: 'Deactivated representative accounts cannot receive a setup link. Reactivate the account first.' });
        return;
      }
      const purpose = target.password_hash ? 'reset' : 'setup';
      const { token, expiresAt } = await createRepresentativeSetupToken(target.id, purpose);
      const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
      res.json({
        ok: true,
        email: target.email,
        purpose,
        setupUrl: `${base}/representative-setup.html?token=${token}`,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (err) {
      console.error('[auth] resend representative setup link failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// POST /api/auth/representative/accounts/:id/deactivate — representative
// only; immediately revokes that representative's sessions. Cannot
// deactivate yourself, and cannot deactivate the last representative who
// can actually log in (active with a password set).
router.post(
  '/representative/accounts/:id/deactivate',
  requirePlatformRepresentative,
  loginLimiter,
  async (req: Request, res: Response) => {
    try {
      const actor = representativeActor(req);
      const id = String(req.params.id || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        res.status(404).json({ error: 'Representative account not found.' });
        return;
      }
      if (id === actor.id) {
        res.status(400).json({ error: 'You cannot deactivate your own representative account.' });
        return;
      }
      const { rows } = await query(
        'SELECT id, email, password_hash, is_active FROM platform_representatives WHERE id = $1',
        [id]
      );
      if (!rows.length) {
        res.status(404).json({ error: 'Representative account not found.' });
        return;
      }
      const target = rows[0];
      if (!target.is_active) {
        res.status(400).json({ error: 'That representative account is already deactivated.' });
        return;
      }
      if (target.password_hash) {
        const { rows: others } = await query(
          `SELECT COUNT(*)::int AS n FROM platform_representatives
            WHERE id <> $1 AND is_active = true AND password_hash IS NOT NULL`,
          [id]
        );
        if (!others[0]?.n) {
          res.status(400).json({ error: 'You cannot deactivate the last active representative.' });
          return;
        }
      }
      const { rows: updated } = await query(
        `UPDATE platform_representatives
            SET is_active = false, deactivated_at = now(),
                deactivated_by_representative_id = $2, deactivated_by_email = $3,
                updated_at = now()
          WHERE id = $1
          RETURNING id, email, is_active, last_login_at, created_at, deactivated_at, deactivated_by_email`,
        [id, actor.id, actor.email]
      );
      await query(`DELETE FROM sessions WHERE sess ->> 'representativeId' = $1`, [id]);
      res.json({
        ok: true,
        representative: {
          id: updated[0].id,
          email: updated[0].email,
          isActive: updated[0].is_active,
          hasPassword: !!target.password_hash,
          status: 'deactivated',
          lastLoginAt: updated[0].last_login_at,
          createdAt: updated[0].created_at,
          deactivatedAt: updated[0].deactivated_at,
          deactivatedByEmail: updated[0].deactivated_by_email,
        },
      });
    } catch (err) {
      console.error('[auth] deactivate representative account failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// POST /api/auth/representative/accounts/:id/reactivate — representative
// only; restores login for a deactivated account. If it never had a
// password, it stays 'setup pending' until a setup link is used.
router.post(
  '/representative/accounts/:id/reactivate',
  requirePlatformRepresentative,
  loginLimiter,
  async (req: Request, res: Response) => {
    try {
      const actor = representativeActor(req);
      const id = String(req.params.id || '');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        res.status(404).json({ error: 'Representative account not found.' });
        return;
      }
      const { rows: updated } = await query(
        `UPDATE platform_representatives
            SET is_active = true, reactivated_at = now(),
                reactivated_by_representative_id = $2, reactivated_by_email = $3,
                updated_at = now()
          WHERE id = $1 AND is_active = false
          RETURNING id, email, password_hash, is_active, last_login_at, created_at,
                    deactivated_at, deactivated_by_email, reactivated_at, reactivated_by_email`,
        [id, actor.id, actor.email]
      );
      if (!updated.length) {
        res.status(400).json({ error: 'That representative account is already active or was not found.' });
        return;
      }
      const r = updated[0];
      res.json({
        ok: true,
        representative: {
          id: r.id,
          email: r.email,
          isActive: r.is_active,
          hasPassword: !!r.password_hash,
          status: r.password_hash ? 'active' : 'setup_pending',
          lastLoginAt: r.last_login_at,
          createdAt: r.created_at,
          deactivatedAt: r.deactivated_at,
          deactivatedByEmail: r.deactivated_by_email,
          reactivatedAt: r.reactivated_at,
          reactivatedByEmail: r.reactivated_by_email,
        },
      });
    } catch (err) {
      console.error('[auth] reactivate representative account failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

// GET /api/auth/representative/setup/:token — validates a setup/reset link
// without consuming it. Invalid, expired, and used links look the same.
router.get('/representative/setup/:token', loginLimiter, async (req: Request, res: Response) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      res.status(400).json({ error: 'This setup link is invalid or has expired.' });
      return;
    }
    const { rows } = await query(
      `SELECT r.email, t.purpose, t.expires_at
         FROM platform_representative_tokens t
         JOIN platform_representatives r ON r.id = t.representative_id
        WHERE t.token_hash = $1 AND t.used_at IS NULL AND t.expires_at > now()
          AND r.is_active = true`,
      [hashRepresentativeToken(token)]
    );
    if (!rows.length) {
      res.status(400).json({ error: 'This setup link is invalid or has expired.' });
      return;
    }
    res.json({ ok: true, email: rows[0].email, purpose: rows[0].purpose, expiresAt: rows[0].expires_at });
  } catch (err) {
    console.error('[auth] representative setup lookup failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/representative/setup — atomically consumes the token and
// sets the representative password. Existing representative sessions die.
router.post('/representative/setup', loginLimiter, async (req: Request, res: Response) => {
  try {
    const { token, password, confirmPassword } = req.body ?? {};
    if (!token || !password || !confirmPassword) {
      res.status(400).json({ error: 'Enter the new password twice.' });
      return;
    }
    if (String(password) !== String(confirmPassword)) {
      res.status(400).json({ error: 'The passwords do not match.' });
      return;
    }
    const policyError = passwordPolicyError(password);
    if (policyError) {
      res.status(400).json({ error: policyError });
      return;
    }
    if (!/^[0-9a-f]{64}$/i.test(String(token))) {
      res.status(400).json({ error: 'This setup link is invalid or has expired.' });
      return;
    }
    const passwordHash = await bcrypt.hash(String(password), BCRYPT_COST);
    const { rows } = await query(
      `WITH claimed AS (
         UPDATE platform_representative_tokens
            SET used_at = now()
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
          RETURNING representative_id
       )
       UPDATE platform_representatives r
          SET password_hash = $2, updated_at = now()
         FROM claimed
        WHERE r.id = claimed.representative_id AND r.is_active = true
        RETURNING r.id, r.email`,
      [hashRepresentativeToken(String(token)), passwordHash]
    );
    if (!rows.length) {
      res.status(400).json({ error: 'This setup link is invalid or has expired.' });
      return;
    }
    await query(`DELETE FROM sessions WHERE sess ->> 'representativeId' = $1`, [rows[0].id]);
    res.json({ ok: true, email: rows[0].email, redirectTo: '/login.html' });
  } catch (err) {
    console.error('[auth] representative setup failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/representative/bootstrap-setup — operator-only recovery /
// first-setup link generation. Requires a strong env secret in a header;
// there is no default secret and the token is never logged.
router.post('/representative/bootstrap-setup', loginLimiter, async (req: Request, res: Response) => {
  try {
    const configured = process.env.REPRESENTATIVE_BOOTSTRAP_SECRET || '';
    const supplied = String(req.get('x-representative-bootstrap-secret') || '');
    const configuredBuf = Buffer.from(configured);
    const suppliedBuf = Buffer.from(supplied);
    const authorized =
      configured.length >= 32 &&
      configuredBuf.length === suppliedBuf.length &&
      crypto.timingSafeEqual(configuredBuf, suppliedBuf);
    if (!authorized) {
      res.status(403).json({ error: 'Not authorized.' });
      return;
    }
    const email = String(req.body?.email || 'adityarander@gmail.com').trim();
    const representative = await findRepresentativeByEmail(email);
    if (!representative || !representative.is_active) {
      res.status(404).json({ error: 'Representative account not found.' });
      return;
    }
    const purpose = representative.password_hash ? 'reset' : 'setup';
    const { token, expiresAt } = await createRepresentativeSetupToken(representative.id, purpose);
    const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    res.json({
      ok: true,
      email: representative.email,
      purpose,
      expiresAt: expiresAt.toISOString(),
      setupUrl: `${base}/representative-setup.html?token=${token}`,
    });
  } catch (err) {
    console.error('[auth] representative bootstrap setup failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/company-approvals — designated representative only.
router.get(
  '/company-approvals',
  requirePlatformRepresentative,
  async (_req: Request, res: Response) => {
    try {
      const { rows } = await query(
        `SELECT c.id, c.name, c.industry, c.address, c.timezone,
                COALESCE(c.approval_requested_at, c.created_at) AS "requestedAt",
                owner.name AS "contactName", owner.email AS "contactEmail",
                COALESCE(inst.legal_name, jr.institution_name) AS "institutionName",
                jr.status AS "institutionJoinStatus"
           FROM companies c
           LEFT JOIN LATERAL (
             SELECT name, email
               FROM users
              WHERE company_id = c.id AND role = 'owner'
              ORDER BY created_at ASC
              LIMIT 1
           ) owner ON true
           LEFT JOIN institution_branches ib ON ib.company_id = c.id
           LEFT JOIN institutions inst ON inst.id = ib.institution_id
           LEFT JOIN LATERAL (
             SELECT institution_name, status
               FROM institution_join_requests
              WHERE requesting_company_id = c.id
              ORDER BY created_at DESC
              LIMIT 1
           ) jr ON true
          WHERE COALESCE(c.approval_status, 'approved') = 'pending'
          ORDER BY COALESCE(c.approval_requested_at, c.created_at) ASC`
      );
      res.json({ ok: true, companies: rows });
    } catch (err) {
      console.error('[auth] company approvals failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

async function decideCompanyApproval(req: Request, res: Response, approve: boolean): Promise<void> {
  const companyId = String(req.params.companyId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(companyId)) {
    res.status(404).json({ error: 'Company not found.' });
    return;
  }
  const nextStatus = approve ? 'approved' : 'rejected';
  const { rows } = await query(
    `UPDATE companies
        SET approval_status = $1,
            approval_decided_at = now(),
            approval_decided_by = NULL,
            approval_decided_by_representative_id = $2,
            approval_decided_by_email = $4,
            trial_ends_at = CASE
              WHEN $1 = 'approved' AND billing_status = 'trial'
                THEN now() + interval '30 days'
              WHEN $1 = 'rejected' AND billing_status = 'trial'
                THEN NULL
              ELSE trial_ends_at
            END,
            billing_updated_at = now()
      WHERE id = $3 AND COALESCE(approval_status, 'approved') = 'pending'
      RETURNING id, name, billing_status, trial_ends_at`,
    [nextStatus, representativeActor(req).id, companyId, representativeActor(req).email]
  );

  if (!rows.length) {
    const { rows: existing } = await query(
      `SELECT COALESCE(approval_status, 'approved') AS approval_status
         FROM companies WHERE id = $1`,
      [companyId]
    );
    if (!existing.length) {
      res.status(404).json({ error: 'Company not found.' });
    } else {
      res.status(409).json({
        error: 'That company has already been decided.',
        approvalStatus: existing[0].approval_status,
      });
    }
    return;
  }

  const company = rows[0];
  const { rows: owners } = await query(
    `SELECT id, name, email FROM users
      WHERE company_id = $1 AND role = 'owner' AND COALESCE(is_active, true) = true
      ORDER BY created_at ASC`,
    [companyId]
  );

  // Best-effort applicant notification. The bell is visible after approval;
  // email uses the existing mailer and is not claimed as guaranteed while
  // the sending domain/test-mode limitation remains.
  try {
    await notify({
      companyId,
      userIds: owners.map((owner: any) => owner.id),
      category: 'approvals',
      type: approve ? 'company_approved' : 'company_rejected',
      title: approve ? 'Your company was approved' : 'Your company was not approved',
      body: approve
        ? `${company.name} is approved. Your 30-day trial starts now.`
        : `${company.name} was not approved for Quick Scheduling.`,
      link: 'schedule',
      bundleKey: `company_decision:${companyId}`,
      payload: { companyId, approvalStatus: nextStatus },
    });
  } catch {
    // notify() is already best-effort.
  }

  const contact = owners[0];
  if (contact?.email) {
    try {
      const { sendMail, escHtml } = await import('../util/mailer.js');
      const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
      const loginUrl = `${base.replace(/\/$/, '')}/login.html`;
      await sendMail({
        to: contact.email,
        subject: approve
          ? '[Quick Scheduling] Your company was approved'
          : '[Quick Scheduling] Your company approval',
        text: approve
          ? `Hi ${contact.name || 'there'},\n\n${company.name} was approved for Quick Scheduling. Your 30-day trial starts now.\n\nSign in here:\n${loginUrl}\n\n— Quick Scheduling`
          : `Hi ${contact.name || 'there'},\n\n${company.name} was not approved for Quick Scheduling, so sign-in is not available.\n\n— Quick Scheduling`,
        html: approve
          ? `<p>Hi ${escHtml(contact.name || 'there')},</p><p><strong>${escHtml(company.name)}</strong> was approved for Quick Scheduling. Your 30-day trial starts now.</p><p><a href="${escHtml(loginUrl)}">Sign in</a></p><p>— Quick Scheduling</p>`
          : `<p>Hi ${escHtml(contact.name || 'there')},</p><p><strong>${escHtml(company.name)}</strong> was not approved for Quick Scheduling, so sign-in is not available.</p><p>— Quick Scheduling</p>`,
      });
    } catch (err) {
      console.error('[auth] company approval email failed:', err);
    }
  }

  res.json({
    ok: true,
    company: {
      id: company.id,
      name: company.name,
      approvalStatus: nextStatus,
      trialEndsAt: company.trial_ends_at,
    },
  });
}

router.post(
  '/company-approvals/:companyId/approve',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await decideCompanyApproval(req, res, true);
    } catch (err) {
      console.error('[auth] approve company failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

router.post(
  '/company-approvals/:companyId/reject',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await decideCompanyApproval(req, res, false);
    } catch (err) {
      console.error('[auth] reject company failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);


const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function revokeCompanySessions(companyIds: string[]): Promise<void> {
  if (!companyIds.length) return;
  await query(
    `DELETE FROM sessions
      WHERE sess ->> 'companyId' = ANY($1::text[])
         OR sess ->> 'homeCompanyId' = ANY($1::text[])
         OR sess ->> 'userId' IN (
              SELECT id::text FROM users WHERE company_id = ANY($2::uuid[])
            )`,
    [companyIds, companyIds]
  );
}

async function notifyCompanyAccountChange(
  req: Request,
  company: { id: string; name: string },
  deactivated: boolean
): Promise<void> {
  const { rows: owners } = await query(
    `SELECT id, name, email FROM users
      WHERE company_id = $1 AND role = 'owner' AND COALESCE(is_active, true) = true
      ORDER BY created_at ASC`,
    [company.id]
  );
  try {
    await notify({
      companyId: company.id,
      userIds: owners.map((owner: any) => owner.id),
      category: 'approvals',
      type: deactivated ? 'company_deactivated' : 'company_reactivated',
      title: deactivated ? 'Your company was deactivated' : 'Your company was reactivated',
      body: deactivated
        ? `${company.name} has been deactivated. Its data is preserved, but sign-in is blocked until it is reactivated.`
        : `${company.name} has been reactivated. You can sign in again.`,
      link: 'schedule',
      bundleKey: `company_account:${company.id}:${deactivated ? 'deactivated' : 'reactivated'}:${Date.now()}`,
      payload: { companyId: company.id, accountStatus: deactivated ? 'deactivated' : 'active' },
    });
  } catch {
    // notify() is already best-effort.
  }
  const contact = owners[0];
  if (contact?.email) {
    try {
      const { sendMail, escHtml } = await import('../util/mailer.js');
      const base = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
      const loginUrl = `${base.replace(/\/$/, '')}/login.html`;
      await sendMail({
        to: contact.email,
        subject: deactivated
          ? '[Quick Scheduling] Your company was deactivated'
          : '[Quick Scheduling] Your company was reactivated',
        text: deactivated
          ? `Hi ${contact.name || 'there'},\n\n${company.name} has been deactivated. Its data is preserved, but sign-in is blocked until it is reactivated.\n\n— Quick Scheduling`
          : `Hi ${contact.name || 'there'},\n\n${company.name} has been reactivated. You can sign in again here:\n${loginUrl}\n\n— Quick Scheduling`,
        html: deactivated
          ? `<p>Hi ${escHtml(contact.name || 'there')},</p><p><strong>${escHtml(company.name)}</strong> has been deactivated. Its data is preserved, but sign-in is blocked until it is reactivated.</p><p>— Quick Scheduling</p>`
          : `<p>Hi ${escHtml(contact.name || 'there')},</p><p><strong>${escHtml(company.name)}</strong> has been reactivated. You can <a href="${escHtml(loginUrl)}">sign in again</a>.</p><p>— Quick Scheduling</p>`,
      });
    } catch (err) {
      console.error('[auth] company account email failed:', err);
    }
  }
}

// GET /api/auth/company-accounts — designated representative only.
// Branch companies carry their institution grouping for the Settings list.
router.get(
  '/company-accounts',
  requirePlatformRepresentative,
  async (_req: Request, res: Response) => {
    try {
      const { rows } = await query(
        `SELECT c.id, c.name, c.industry, c.created_at AS "createdAt",
                COALESCE(c.approval_status, 'approved') AS "approvalStatus",
                COALESCE(c.account_status, 'active') AS "accountStatus",
                c.approval_requested_at AS "approvalRequestedAt",
                c.approval_decided_at AS "approvalDecidedAt",
                c.deactivated_at AS "deactivatedAt",
                COALESCE(c.deactivated_by_email, deactivated_by.name) AS "deactivatedByName",
                c.reactivated_at AS "reactivatedAt",
                COALESCE(c.reactivated_by_email, reactivated_by.name) AS "reactivatedByName",
                owner.name AS "contactName", owner.email AS "contactEmail",
                last_login."lastLoginAt",
                inst.id AS "institutionId", inst.legal_name AS "institutionName",
                ib.kind AS "branchKind",
                inst.deactivated_at AS "institutionDeactivatedAt",
                COALESCE(inst.deactivated_by_email, inst_deactivated_by.name) AS "institutionDeactivatedByName",
                inst.reactivated_at AS "institutionReactivatedAt",
                COALESCE(inst.reactivated_by_email, inst_reactivated_by.name) AS "institutionReactivatedByName"
           FROM companies c
           LEFT JOIN LATERAL (
             SELECT name, email
               FROM users
              WHERE company_id = c.id AND role = 'owner'
              ORDER BY created_at ASC
              LIMIT 1
           ) owner ON true
           LEFT JOIN LATERAL (
             SELECT MAX(created_at) AS "lastLoginAt"
               FROM login_activity
              WHERE company_id = c.id AND outcome = 'success'
           ) last_login ON true
           LEFT JOIN institution_branches ib ON ib.company_id = c.id
           LEFT JOIN institutions inst ON inst.id = ib.institution_id
           LEFT JOIN users deactivated_by ON deactivated_by.id = c.deactivated_by
           LEFT JOIN users reactivated_by ON reactivated_by.id = c.reactivated_by
           LEFT JOIN users inst_deactivated_by ON inst_deactivated_by.id = inst.deactivated_by
           LEFT JOIN users inst_reactivated_by ON inst_reactivated_by.id = inst.reactivated_by
          ORDER BY COALESCE(inst.legal_name, c.name) ASC,
                   CASE WHEN ib.kind = 'main' THEN 0 ELSE 1 END,
                   c.created_at ASC`
      );
      const companies = rows.map((row: any) => ({
        ...row,
        status:
          row.accountStatus === 'deactivated'
            ? 'deactivated'
            : row.approvalStatus === 'approved'
              ? 'active'
              : row.approvalStatus,
      }));
      res.json({ ok: true, companies });
    } catch (err) {
      console.error('[auth] company accounts failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

async function setCompanyAccountStatus(
  req: Request,
  res: Response,
  deactivate: boolean
): Promise<void> {
  const companyId = String(req.params.companyId || '');
  if (!UUID_RE.test(companyId)) {
    res.status(404).json({ error: 'Company not found.' });
    return;
  }
  const { rows: existing } = await query(
    `SELECT id, name,
            COALESCE(approval_status, 'approved') AS approval_status,
            COALESCE(account_status, 'active') AS account_status
       FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!existing.length) {
    res.status(404).json({ error: 'Company not found.' });
    return;
  }
  const company = existing[0];
  if (deactivate) {
    if (company.approval_status !== 'approved') {
      res.status(409).json({
        error: 'Only an approved company can be deactivated. Use Company approvals for a pending company.',
        approvalStatus: company.approval_status,
        accountStatus: company.account_status,
      });
      return;
    }
    if (company.account_status === 'deactivated') {
      res.status(409).json({ error: 'That company is already deactivated.', accountStatus: 'deactivated' });
      return;
    }
  } else if (company.account_status !== 'deactivated') {
    res.status(409).json({ error: 'That company is not deactivated.', accountStatus: company.account_status });
    return;
  }

  const { rows } = await query(
    deactivate
      ? `UPDATE companies
            SET account_status = 'deactivated',
                deactivated_at = now(),
                deactivated_by = NULL,
                deactivated_by_representative_id = $2,
                deactivated_by_email = $3
          WHERE id = $1
            AND COALESCE(approval_status, 'approved') = 'approved'
            AND COALESCE(account_status, 'active') = 'active'
          RETURNING id, name, approval_status, account_status,
                    deactivated_at, deactivated_by, deactivated_by_representative_id, deactivated_by_email, reactivated_at, reactivated_by, reactivated_by_representative_id, reactivated_by_email`
      : `UPDATE companies
            SET account_status = 'active',
                reactivated_at = now(),
                reactivated_by = NULL,
                reactivated_by_representative_id = $2,
                reactivated_by_email = $3
          WHERE id = $1
            AND COALESCE(account_status, 'active') = 'deactivated'
          RETURNING id, name, approval_status, account_status,
                    deactivated_at, deactivated_by, deactivated_by_representative_id, deactivated_by_email, reactivated_at, reactivated_by, reactivated_by_representative_id, reactivated_by_email`,
    [companyId, representativeActor(req).id, representativeActor(req).email]
  );
  if (!rows.length) {
    res.status(409).json({ error: 'That company account status has already changed.' });
    return;
  }
  if (deactivate) await revokeCompanySessions([companyId]);
  await notifyCompanyAccountChange(req, rows[0], deactivate);
  res.json({
    ok: true,
    company: {
      id: rows[0].id,
      name: rows[0].name,
      approvalStatus: rows[0].approval_status,
      accountStatus: rows[0].account_status,
      status: deactivate ? 'deactivated' : 'active',
      deactivatedAt: rows[0].deactivated_at,
      deactivatedBy: rows[0].deactivated_by_representative_id || rows[0].deactivated_by,
      reactivatedAt: rows[0].reactivated_at,
      reactivatedBy: rows[0].reactivated_by_representative_id || rows[0].reactivated_by,
    },
  });
}

router.post(
  '/company-accounts/:companyId/deactivate',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await setCompanyAccountStatus(req, res, true);
    } catch (err) {
      console.error('[auth] deactivate company failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

router.post(
  '/company-accounts/:companyId/reactivate',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await setCompanyAccountStatus(req, res, false);
    } catch (err) {
      console.error('[auth] reactivate company failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

async function setInstitutionAccountStatus(
  req: Request,
  res: Response,
  deactivate: boolean
): Promise<void> {
  const institutionId = String(req.params.institutionId || '');
  if (!UUID_RE.test(institutionId)) {
    res.status(404).json({ error: 'Institution not found.' });
    return;
  }
  const { rows: institutions } = await query(
    'SELECT id, legal_name FROM institutions WHERE id = $1',
    [institutionId]
  );
  if (!institutions.length) {
    res.status(404).json({ error: 'Institution not found.' });
    return;
  }
  const { rows: branches } = await query(
    `SELECT c.id, c.name, ib.kind,
            COALESCE(c.approval_status, 'approved') AS approval_status,
            COALESCE(c.account_status, 'active') AS account_status
       FROM institution_branches ib
       JOIN companies c ON c.id = ib.company_id
      WHERE ib.institution_id = $1
      ORDER BY CASE WHEN ib.kind = 'main' THEN 0 ELSE 1 END, c.created_at ASC`,
    [institutionId]
  );
  if (!branches.length) {
    res.status(404).json({ error: 'Institution has no linked branches.' });
    return;
  }
  const affected = branches.filter((branch: any) =>
    deactivate
      ? branch.approval_status === 'approved' && branch.account_status === 'active'
      : branch.account_status === 'deactivated'
  );
  if (!affected.length) {
    res.status(409).json({
      error: deactivate
        ? 'That institution has no active approved branches to deactivate.'
        : 'That institution has no deactivated branches to reactivate.',
    });
    return;
  }
  const affectedIds = affected.map((branch: any) => branch.id);

  await query(
    deactivate
      ? `UPDATE companies
            SET account_status = 'deactivated',
                deactivated_at = now(),
                deactivated_by = NULL,
                deactivated_by_representative_id = $2,
                deactivated_by_email = $3
          WHERE id = ANY($1::uuid[])
            AND COALESCE(approval_status, 'approved') = 'approved'
            AND COALESCE(account_status, 'active') = 'active'`
      : `UPDATE companies
            SET account_status = 'active',
                reactivated_at = now(),
                reactivated_by = NULL,
                reactivated_by_representative_id = $2,
                reactivated_by_email = $3
          WHERE id = ANY($1::uuid[])
            AND COALESCE(account_status, 'active') = 'deactivated'`,
    [affectedIds, representativeActor(req).id, representativeActor(req).email]
  );
  const { rows: institutionRows } = await query(
    deactivate
      ? `UPDATE institutions
            SET deactivated_at = now(), deactivated_by = NULL, deactivated_by_representative_id = $2, deactivated_by_email = $3
          WHERE id = $1
          RETURNING id, legal_name, deactivated_at, deactivated_by, deactivated_by_representative_id, deactivated_by_email,
                    reactivated_at, reactivated_by, reactivated_by_representative_id, reactivated_by_email`
      : `UPDATE institutions
            SET reactivated_at = now(), reactivated_by = NULL, reactivated_by_representative_id = $2, reactivated_by_email = $3
          WHERE id = $1
          RETURNING id, legal_name, deactivated_at, deactivated_by, deactivated_by_representative_id, deactivated_by_email,
                    reactivated_at, reactivated_by, reactivated_by_representative_id, reactivated_by_email`,
    [institutionId, representativeActor(req).id, representativeActor(req).email]
  );

  if (deactivate) await revokeCompanySessions(affectedIds);
  for (const branch of affected) {
    // eslint-disable-next-line no-await-in-loop
    await notifyCompanyAccountChange(req, branch, deactivate);
  }

  res.json({
    ok: true,
    institution: {
      id: institutionRows[0].id,
      name: institutionRows[0].legal_name,
      deactivatedAt: institutionRows[0].deactivated_at,
      deactivatedBy: institutionRows[0].deactivated_by_representative_id || institutionRows[0].deactivated_by,
      reactivatedAt: institutionRows[0].reactivated_at,
      reactivatedBy: institutionRows[0].reactivated_by_representative_id || institutionRows[0].reactivated_by,
    },
    affectedCompanyIds: affectedIds,
    affectedCount: affectedIds.length,
    skippedCompanyIds: branches
      .filter((branch: any) => !affectedIds.includes(branch.id))
      .map((branch: any) => branch.id),
  });
}

router.post(
  '/company-accounts/institutions/:institutionId/deactivate',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await setInstitutionAccountStatus(req, res, true);
    } catch (err) {
      console.error('[auth] deactivate institution failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

router.post(
  '/company-accounts/institutions/:institutionId/reactivate',
  requirePlatformRepresentative,
  async (req: Request, res: Response) => {
    try {
      await setInstitutionAccountStatus(req, res, false);
    } catch (err) {
      console.error('[auth] reactivate institution failed:', err);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  }
);

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// DEV ONLY: in-memory map of token hash -> raw token so the dev-token endpoint
// can hand the test token back without an email round-trip. Never persisted.
const devTokens = new Map<string, { token: string; expiresAt: number }>();

function devStoreToken(tokenHash: string, token: string, expiresAtMs: number): void {
  if (!isDev()) return;
  devTokens.set(tokenHash, { token, expiresAt: expiresAtMs });
  for (const [k, v] of devTokens) {
    if (v.expiresAt < Date.now()) devTokens.delete(k);
  }
}

// POST /api/auth/password-reset/request — always 200 {ok:true} (no enumeration).
router.post('/password-reset/request', resetRequestLimiter, async (req: Request, res: Response) => {
  try {
    const { email } = req.body ?? {};
    const cleanEmail = typeof email === 'string' ? email.trim() : '';
    if (EMAIL_RE.test(cleanEmail)) {
      const { rows } = await query<DbUser>('SELECT id, email FROM users WHERE lower(email) = lower($1)', [
        cleanEmail,
      ]);
      if (rows.length) {
        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + RESET_TTL_MS);
        const tokenHash = hashToken(token);
        await query(
          `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [crypto.randomUUID(), rows[0].id, tokenHash, expiresAt.toISOString()]
        );
        devStoreToken(tokenHash, token, expiresAt.getTime());
        // Email the reset link (Resend). Never reveal whether the account exists.
        try {
          const { sendMail, escHtml } = await import('../util/mailer.js');
          const base = `${req.protocol}://${req.get('host')}`;
          const resetLink = `${base}/reset.html?token=${token}`;
          const subject = '[Quick Scheduling] Reset your password';
          const text =
            `Hi there,\n\n` +
            `We received a request to reset your Quick Scheduling password.\n\n` +
            `Reset it here:\n${resetLink}\n\n` +
            `This link expires in 1 hour. If you didn't request this, you can ignore this email.\n\n` +
            `— Quick Scheduling`;
          const html =
            `<p>Hi there,</p>` +
            `<p>We received a request to reset your Quick Scheduling password.</p>` +
            `<p><a href="${escHtml(resetLink)}">Reset your password</a></p>` +
            `<p style="color:#666;font-size:0.9em">This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>` +
            `<p>— Quick Scheduling</p>`;
          await sendMail({ to: rows[0].email, subject, text, html });
        } catch (err) {
          // Log and continue: the endpoint must not reveal whether the email exists
          // or whether sending worked.
          console.error('[auth] password-reset email failed:', err);
        }
        if (isDev()) {
          console.log(`[auth][dev] password reset token for ${rows[0].email}: ${token}`);
        }
      }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[auth] password-reset request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// GET /api/auth/password-reset/dev-token?email= — DEV ONLY, for testing without email.
router.get('/password-reset/dev-token', async (req: Request, res: Response) => {
  if (!isDev()) {
    res.status(404).json({ error: 'Not found.' });
    return;
  }
  try {
    const email = typeof req.query.email === 'string' ? req.query.email.trim() : '';
    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ error: 'A valid email is required.' });
      return;
    }
    const { rows } = await query<{ id: string; token_hash: string }>(
      `SELECT prt.id, prt.token_hash
       FROM password_reset_tokens prt
       JOIN users u ON u.id = prt.user_id
       WHERE lower(u.email) = lower($1) AND prt.used_at IS NULL AND prt.expires_at > now()
       ORDER BY prt.created_at DESC LIMIT 1`,
      [email]
    );
    if (!rows.length) {
      res.status(404).json({ error: 'No active reset token for that email.' });
      return;
    }
    const entry = devTokens.get(rows[0].token_hash);
    if (!entry) {
      res.status(404).json({ error: 'No active reset token for that email.' });
      return;
    }
    res.json({ token: entry.token });
  } catch (err) {
    console.error('[auth] dev-token failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// POST /api/auth/password-reset/confirm — validates token, sets new password,
// marks token used, destroys ALL sessions for the user.
router.post('/password-reset/confirm', async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body ?? {};
    if (!token || !newPassword) {
      res.status(400).json({ error: 'Token and a new password are required.' });
      return;
    }
    const newPwErr = passwordPolicyError(newPassword);
    if (newPwErr) {
      res.status(400).json({ error: newPwErr });
      return;
    }

    const tokenHash = hashToken(String(token));
    const { rows } = await query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM password_reset_tokens
       WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
      [tokenHash]
    );
    if (!rows.length) {
      res.status(400).json({ error: 'That reset link is invalid or has expired.' });
      return;
    }
    const { id: tokenId, user_id: userId } = rows[0];
    const passwordHash = await bcrypt.hash(String(newPassword), BCRYPT_COST);

    await query('UPDATE password_reset_tokens SET used_at = now() WHERE id = $1', [tokenId]);
    await query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, userId]);
    // Invalidate every session for this user so a stolen session can't linger.
    await query(`DELETE FROM sessions WHERE sess ->> 'userId' = $1`, [userId]);

    res.json({ ok: true });
  } catch (err) {
    console.error('[auth] password-reset confirm failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

export default router;
