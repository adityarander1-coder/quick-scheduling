import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { query } from '../db.js';
import { notify } from './notify.js';
import {
  billingDeactivationMessage,
  enforceCompanyBillingDeadline,
} from './billingAccess.js';

export type CompanyApprovalStatus = 'pending' | 'approved' | 'rejected';
export type CompanyAccountStatus = 'active' | 'deactivated';
export type CompanyAccessStatus = CompanyApprovalStatus | 'deactivated' | 'payment_required';
export type LoginActivitySource =
  | 'login'
  | 'invite_accept'
  | 'branch_invite_accept'
  | 'plan_approval_login'
  | 'representative_login';

const REPEATED_FAILURE_THRESHOLD = 5;
const REPEATED_FAILURE_WINDOW_MINUTES = 15;
const LOGIN_ACTIVITY_RETENTION_DAYS = 180;
let lastRetentionPruneAt = 0;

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
  const state = await enforceCompanyBillingDeadline(companyId, 'access_check');
  if (!state) return null;
  if (state.accountStatus === 'deactivated') return 'deactivated';
  if (state.approvalStatus !== 'approved') {
    return state.approvalStatus as CompanyApprovalStatus;
  }
  if (state.billingDeactivatedAt) return 'payment_required';
  return 'approved';
}

export function companyApprovalBlockedMessage(
  status: CompanyAccessStatus,
  billingReason?: string | null
): string {
  if (status === 'payment_required') {
    return billingDeactivationMessage(billingReason);
  }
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
  representativeId?: string | null;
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
    if (input.outcome === 'success' && (input.userId || input.representativeId)) {
      const { rows } = await query(
        `SELECT 1 FROM login_activity
          WHERE outcome = 'success' AND device_signature = $3
            AND (($1::uuid IS NOT NULL AND user_id = $1)
              OR ($2::uuid IS NOT NULL AND representative_id = $2))
          LIMIT 1`,
        [input.userId || null, input.representativeId || null, device.deviceSignature]
      );
      isNewDevice = rows.length === 0;
    }

    const { rows } = await query(
      `INSERT INTO login_activity
         (company_id, user_id, representative_id, attempted_email, outcome, failure_reason, source,
          ip_address, user_agent, browser, os, device_type, device_label,
          device_signature, is_new_device)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        input.companyId || null,
        input.userId || null,
        input.representativeId || null,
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
    const { rows } = await query(
      `SELECT email FROM platform_representatives
        WHERE is_active = true AND password_hash IS NOT NULL
        ORDER BY created_at ASC`
    );
    if (!rows.length) {
      console.warn('[company-approvals] new company is pending, but no active representative login has completed setup.');
      return;
    }
    const { sendMail, escHtml } = await import('./mailer.js');
    const base = (process.env.APP_URL || 'https://quick-scheduling.onrender.com').replace(/\/$/, '');
    const link = `${base}/representative.html`;
    const contact = [input.contactName, input.contactEmail].filter(Boolean).join(' · ');
    for (const row of rows) {
      try {
        await sendMail({
          to: row.email,
          subject: '[Quick Scheduling] New company waiting for approval',
          text: `${input.companyName}${contact ? ` (${contact})` : ''} signed up and is waiting for approval.\n\nReview it here:\n${link}\n\n— Quick Scheduling`,
          html: `<p><strong>${escHtml(input.companyName)}</strong>${contact ? ` (${escHtml(contact)})` : ''} signed up and is waiting for approval.</p><p><a href="${escHtml(link)}">Review company approvals</a></p><p>— Quick Scheduling</p>`,
        });
      } catch (err) {
        console.error('[company-approvals] representative email failed:', err);
      }
    }
  } catch (err) {
    console.error('[company-approvals] representative alert failed:', err);
  }
}
