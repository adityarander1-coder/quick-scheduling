import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { query } from '../db.js';
import { notify } from './notify.js';

export type CompanyApprovalStatus = 'pending' | 'approved' | 'rejected';
export type CompanyAccountStatus = 'active' | 'deactivated';
export type CompanyAccessStatus = CompanyApprovalStatus | 'deactivated';
export type LoginActivitySource =
  | 'login'
  | 'invite_accept'
  | 'branch_invite_accept'
  | 'plan_approval_login';

const DEFAULT_PLATFORM_REPRESENTATIVE_EMAIL = 'adityarander1@gmail.com';
const REPEATED_FAILURE_THRESHOLD = 5;
const REPEATED_FAILURE_WINDOW_MINUTES = 15;
const LOGIN_ACTIVITY_RETENTION_DAYS = 180;
let lastRetentionPruneAt = 0;

function parseEmailList(value: string | undefined): string[] {
  if (!value) return [];
  return [...new Set(
    value
      .split(/[,;]/)
      .map((part) => part.trim().toLowerCase())
      .filter((part) => part.includes('@'))
  )];
}

/**
 * The designated Quick Scheduling representative is a server-side allowlist,
 * not a company role. PLATFORM_REPRESENTATIVE_EMAILS is the explicit setting.
 * The fallbacks preserve the platform-notification account already used by
 * the app when that setting has not been added yet.
 */
export function platformRepresentativeEmails(): string[] {
  const explicit = parseEmailList(process.env.PLATFORM_REPRESENTATIVE_EMAILS);
  if (explicit.length) return explicit;

  const platformAlert = parseEmailList(process.env.PLATFORM_ALERT_EMAIL);
  if (platformAlert.length) return platformAlert;

  const notification = parseEmailList(process.env.NOTIFICATION_EMAIL);
  if (notification.length) return notification;

  return [DEFAULT_PLATFORM_REPRESENTATIVE_EMAIL];
}

export function isPlatformRepresentativeEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  return platformRepresentativeEmails().includes(email.trim().toLowerCase());
}

export async function sessionUserIsPlatformRepresentative(req: Request): Promise<boolean> {
  const userId = (req.session as any)?.userId;
  if (!userId) return false;
  const { rows } = await query(
    `SELECT email FROM users WHERE id = $1 AND COALESCE(is_active, true) = true`,
    [userId]
  );
  return rows.length > 0 && isPlatformRepresentativeEmail(rows[0].email);
}

export async function requirePlatformRepresentative(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (!(await sessionUserIsPlatformRepresentative(req))) {
      res.status(403).json({ error: 'Only the designated Quick Scheduling representative can do this.' });
      return;
    }
    next();
  } catch (err) {
    console.error('[company-approvals] representative check failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
}

export async function getCompanyApprovalStatus(
  companyId: string | null | undefined
): Promise<CompanyApprovalStatus | null> {
  if (!companyId) return null;
  const { rows } = await query(
    `SELECT COALESCE(approval_status, 'approved') AS approval_status
       FROM companies WHERE id = $1`,
    [companyId]
  );
  return rows.length ? rows[0].approval_status : null;
}

export async function getCompanyAccessStatus(
  companyId: string | null | undefined
): Promise<CompanyAccessStatus | null> {
  if (!companyId) return null;
  const { rows } = await query(
    `SELECT COALESCE(approval_status, 'approved') AS approval_status,
            COALESCE(account_status, 'active') AS account_status
       FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) return null;
  return rows[0].account_status === 'deactivated'
    ? 'deactivated'
    : rows[0].approval_status;
}

export function companyApprovalBlockedMessage(status: CompanyAccessStatus): string {
  if (status === 'deactivated') {
    return 'This company account has been deactivated. Contact the Quick Scheduling representative if you believe this is a mistake.';
  }
  return status === 'rejected'
    ? 'This company was not approved for Quick Scheduling, so sign-in is not available.'
    : 'This company is waiting for approval from a Quick Scheduling representative. You will be able to sign in after it is approved.';
}

function requestIp(req: Request): string | null {
  const forwarded = req.headers['x-forwarded-for'];
  const forwardedFirst = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0]
      : '';
  const raw = String(req.ip || forwardedFirst || req.socket?.remoteAddress || '').trim();
  if (!raw) return null;
  return raw.replace(/^::ffff:/i, '').slice(0, 100);
}

function parseUserAgent(userAgent: string): {
  browser: string;
  os: string;
  deviceType: string;
  deviceLabel: string;
  deviceSignature: string;
} {
  const ua = userAgent || '';

  let browser = 'Unknown browser';
  if (/Edg\//i.test(ua)) browser = 'Microsoft Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser\//i.test(ua)) browser = 'Samsung Internet';
  else if (/CriOS\/|Chrome\//i.test(ua)) browser = 'Chrome';
  else if (/FxiOS\/|Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua)) browser = 'Safari';

  let os = 'Unknown system';
  if (/Windows NT/i.test(ua)) os = 'Windows';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/CrOS/i.test(ua)) os = 'ChromeOS';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let deviceType = 'Desktop';
  if (/iPad|Tablet/i.test(ua)) deviceType = 'Tablet';
  else if (/Mobile|iPhone|iPod|Android/i.test(ua)) deviceType = 'Mobile';

  const deviceLabel = browser === 'Unknown browser' && os === 'Unknown system'
    ? 'Unknown device'
    : `${browser} on ${os}`;
  const deviceSignature = crypto
    .createHash('sha256')
    .update(`${browser}|${os}|${deviceType}`.toLowerCase())
    .digest('hex');

  return { browser, os, deviceType, deviceLabel, deviceSignature };
}

async function pruneLoginActivityBestEffort(): Promise<void> {
  const now = Date.now();
  if (now - lastRetentionPruneAt < 24 * 60 * 60 * 1000) return;
  lastRetentionPruneAt = now;
  await query(
    `DELETE FROM login_activity
      WHERE created_at < now() - ($1::int * interval '1 day')`,
    [LOGIN_ACTIVITY_RETENTION_DAYS]
  );
}

async function alertCompanyOwners(input: {
  companyId: string;
  type: string;
  title: string;
  body: string;
  bundleKey: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  const { rows } = await query(
    `SELECT id FROM users
      WHERE company_id = $1 AND role = 'owner'
        AND COALESCE(is_active, true) = true`,
    [input.companyId]
  );
  if (!rows.length) return;
  await notify({
    companyId: input.companyId,
    userIds: rows.map((row: any) => row.id),
    category: 'approvals',
    type: input.type,
    title: input.title,
    body: input.body,
    link: 'settings/login-activity',
    bundleKey: input.bundleKey,
    payload: input.payload,
  });
}

export interface RecordLoginActivityInput {
  companyId?: string | null;
  userId?: string | null;
  userName?: string | null;
  attemptedEmail: string;
  outcome: 'success' | 'failure';
  failureReason?: string | null;
  source?: LoginActivitySource;
}

/**
 * Best-effort security logging. A logging or alerting failure must never
 * turn a valid sign-in into a server error or reveal account existence.
 */
export async function recordLoginActivity(
  req: Request,
  input: RecordLoginActivityInput
): Promise<{ id: string; isNewDevice: boolean } | null> {
  try {
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 1000);
    const device = parseUserAgent(userAgent);
    const ipAddress = requestIp(req);
    const attemptedEmail = String(input.attemptedEmail || '').trim().toLowerCase().slice(0, 320) || '(no email)';
    const source = input.source || 'login';

    let isNewDevice = false;
    if (input.outcome === 'success' && input.userId) {
      const { rows } = await query(
        `SELECT 1 FROM login_activity
          WHERE user_id = $1 AND outcome = 'success' AND device_signature = $2
          LIMIT 1`,
        [input.userId, device.deviceSignature]
      );
      isNewDevice = rows.length === 0;
    }

    const { rows } = await query(
      `INSERT INTO login_activity
         (company_id, user_id, attempted_email, outcome, failure_reason, source,
          ip_address, user_agent, browser, os, device_type, device_label,
          device_signature, is_new_device)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        input.companyId || null,
        input.userId || null,
        attemptedEmail,
        input.outcome,
        input.failureReason || null,
        source,
        ipAddress,
        userAgent || null,
        device.browser,
        device.os,
        device.deviceType,
        device.deviceLabel,
        device.deviceSignature,
        isNewDevice,
      ]
    );

    try {
      await pruneLoginActivityBestEffort();
    } catch (err) {
      console.error('[login-activity] retention prune failed:', err);
    }

    if (input.companyId && input.userId && input.outcome === 'success' && isNewDevice) {
      const who = input.userName || attemptedEmail;
      await alertCompanyOwners({
        companyId: input.companyId,
        type: 'login_new_device',
        title: 'New-device sign-in',
        body: `${who} signed in from a new device (${device.deviceLabel}${ipAddress ? `, IP ${ipAddress}` : ''}).`,
        bundleKey: `login_new_device:${input.userId}:${device.deviceSignature}`,
        payload: { userId: input.userId, deviceLabel: device.deviceLabel, ipAddress },
      });
    }

    if (
      input.companyId &&
      input.userId &&
      input.outcome === 'failure' &&
      input.failureReason === 'invalid_password'
    ) {
      const { rows: countRows } = await query(
        `SELECT COUNT(*)::int AS count
           FROM login_activity
          WHERE user_id = $1
            AND outcome = 'failure'
            AND failure_reason = 'invalid_password'
            AND created_at >= now() - ($2::int * interval '1 minute')`,
        [input.userId, REPEATED_FAILURE_WINDOW_MINUTES]
      );
      const failureCount = Number(countRows[0]?.count || 0);
      if (failureCount >= REPEATED_FAILURE_THRESHOLD) {
        const bundleKey = `login_repeated_failures:${input.userId}`;
        const { rows: recentAlerts } = await query(
          `SELECT 1 FROM notifications
            WHERE company_id = $1 AND type = 'login_repeated_failures'
              AND bundle_key = $2 AND created_at >= now() - interval '1 hour'
            LIMIT 1`,
          [input.companyId, bundleKey]
        );
        if (!recentAlerts.length) {
          const who = input.userName || attemptedEmail;
          await alertCompanyOwners({
            companyId: input.companyId,
            type: 'login_repeated_failures',
            title: 'Repeated failed sign-ins',
            body: `${failureCount} failed sign-in attempts for ${who} in the last ${REPEATED_FAILURE_WINDOW_MINUTES} minutes${ipAddress ? ` (latest IP ${ipAddress})` : ''}.`,
            bundleKey,
            payload: { userId: input.userId, failureCount, ipAddress },
          });
        }
      }
    }

    return { id: rows[0].id, isNewDevice };
  } catch (err) {
    console.error('[login-activity] recording failed:', err);
    return null;
  }
}

export async function notifyRepresentativesOfPendingCompany(input: {
  companyId: string;
  companyName: string;
  contactName?: string | null;
  contactEmail?: string | null;
}): Promise<void> {
  try {
    const emails = platformRepresentativeEmails();
    const { rows } = await query(
      `SELECT u.id, u.company_id
         FROM users u
         JOIN companies c ON c.id = u.company_id
        WHERE lower(u.email) = ANY($1::text[])
          AND COALESCE(u.is_active, true) = true
          AND COALESCE(c.approval_status, 'approved') = 'approved'
        ORDER BY CASE u.role WHEN 'owner' THEN 0 WHEN 'scheduler' THEN 1 ELSE 2 END,
                 u.created_at ASC`,
      [emails]
    );

    if (!rows.length) {
      console.warn(
        '[company-approvals] new company is pending, but no active approved-company account matches the representative allowlist.'
      );
      return;
    }

    const byCompany = new Map<string, string[]>();
    for (const row of rows) {
      const list = byCompany.get(row.company_id) || [];
      list.push(row.id);
      byCompany.set(row.company_id, list);
    }

    const contact = [input.contactName, input.contactEmail].filter(Boolean).join(' · ');
    for (const [companyId, userIds] of byCompany) {
      await notify({
        companyId,
        userIds,
        category: 'approvals',
        type: 'company_approval_requested',
        title: 'New company waiting for approval',
        body: `${input.companyName}${contact ? ` (${contact})` : ''} signed up and is waiting for approval.`,
        link: 'settings/company-approvals',
        bundleKey: `company_approval_requested:${input.companyId}`,
        payload: { pendingCompanyId: input.companyId },
      });
    }
  } catch (err) {
    console.error('[company-approvals] representative alert failed:', err);
  }
}
