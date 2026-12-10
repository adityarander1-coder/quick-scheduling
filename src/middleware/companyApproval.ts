import type { NextFunction, Request, Response } from 'express';
import {
  companyApprovalBlockedMessage,
  getCompanyAccessStatus,
} from '../util/loginActivity.js';
import { getCompanyBillingState } from '../util/billingAccess.js';

/**
 * Defense in depth for a session that already existed when a company became
 * pending/rejected/manually deactivated/payment-deactivated.
 *
 * Payment deactivation is billing-only for the owner: auth status/logout
 * and /api/billing/* remain available so the owner can pay and restore the
 * company. Employees/schedulers and every workspace API remain blocked.
 * Representative sessions have no companyId and use their own gate.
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

    if (
      status === 'payment_required' &&
      session.role === 'owner' &&
      (path === '/billing' || path.startsWith('/billing/'))
    ) {
      next();
      return;
    }

    const billingState =
      status === 'payment_required'
        ? await getCompanyBillingState(session.companyId)
        : null;
    res.status(403).json({
      error: companyApprovalBlockedMessage(
        status,
        billingState?.billingDeactivationReason
      ),
      approvalStatus: status,
      accountStatus: status === 'deactivated' ? 'deactivated' : 'active',
      billingStatus: billingState?.billingStatus,
      paymentRequired: status === 'payment_required',
      billingDeactivationReason: billingState?.billingDeactivationReason || null,
    });
  } catch (err) {
    console.error('[company-approvals] approval gate failed:', err);
    res.status(503).json({ error: 'Company account status could not be checked. Please try again.' });
  }
}
