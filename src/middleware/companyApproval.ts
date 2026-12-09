import type { NextFunction, Request, Response } from 'express';
import {
  companyApprovalBlockedMessage,
  getCompanyAccessStatus,
  sessionUserIsPlatformRepresentative,
} from '../util/loginActivity.js';

/**
 * Defense in depth for a session that already existed when a company became
 * pending/rejected/deactivated. Normal sign-in and signup do not create such a session.
 * Auth status/logout, representative approval endpoints, and switching back
 * to the home company remain available. A representative may also read the
 * bell so a pending-company alert is reachable from that session.
 */
export async function companyApprovalGate(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const session = req.session as any;
  if (!session?.userId || !session?.companyId) {
    next();
    return;
  }

  const path = req.path || '/';
  const alwaysAllowed =
    (req.method === 'GET' && path === '/auth/me') ||
    (req.method === 'POST' && path === '/auth/logout') ||
    path === '/auth/company-approvals' ||
    path.startsWith('/auth/company-approvals/') ||
    path === '/auth/company-accounts' ||
    path.startsWith('/auth/company-accounts/') ||
    (req.method === 'POST' && path === '/institutions/switch-home');

  if (alwaysAllowed) {
    next();
    return;
  }

  try {
    const status = await getCompanyAccessStatus(session.companyId);
    if (!status || status === 'approved') {
      next();
      return;
    }

    const representativeBellRead =
      (req.method === 'GET' && (path === '/notifications' || path === '/notifications/unread-count')) ||
      (req.method === 'POST' &&
        (path === '/notifications/read-all' || /^\/notifications\/[^/]+\/read$/.test(path)));

    if (representativeBellRead && (await sessionUserIsPlatformRepresentative(req))) {
      next();
      return;
    }

    res.status(403).json({
      error: companyApprovalBlockedMessage(status),
      approvalStatus: status,
      accountStatus: status === 'deactivated' ? 'deactivated' : 'active',
    });
  } catch (err) {
    console.error('[company-approvals] approval gate failed:', err);
    res.status(503).json({ error: 'Company account status could not be checked. Please try again.' });
  }
}
