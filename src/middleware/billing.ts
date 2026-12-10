// middleware/billing.ts — company billing-status information and write gate.
// Representative approval starts a no-card 30-day trial. Trial/payment
// deactivation itself is enforced by companyApprovalGate; this gate is a
// second layer for writes.

import { Request, Response, NextFunction } from 'express';
import { query } from '../db';
import { billingPlanOptions } from '../util/stripe';

export type BillingStatus =
  | 'trial'
  | 'active'
  | 'past_due'
  | 'payment_required'
  | 'read_only'
  | 'suspended'
  | 'canceled';

export interface BillingInfo {
  status: BillingStatus;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  graceEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
  hasSubscription: boolean;
  needsPaymentMethod: boolean;
  paymentRequired: boolean;
  paymentEnforcementEnabled: boolean;
  plan: string | null;
  plans: ReturnType<typeof billingPlanOptions>;
  billingDeactivatedAt: string | null;
  billingDeactivationReason: string | null;
  billingRestoredAt: string | null;
  manualDeactivated: boolean;
  accessAllowed: boolean;
}

export function writesAllowed(status: BillingStatus): boolean {
  return status === 'trial' || status === 'active';
}

function toIso(v: any): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString();
  return null;
}

export async function loadBillingInfo(companyId: string): Promise<BillingInfo | null> {
  const { rows } = await query(
    `SELECT billing_status, trial_ends_at, current_period_end, grace_ends_at,
            cancel_at_period_end, stripe_subscription_id,
            COALESCE(payment_enforcement_enabled, false) AS payment_enforcement_enabled,
            billing_plan, billing_deactivated_at, billing_deactivation_reason,
            billing_restored_at,
            COALESCE(account_status, 'active') AS account_status,
            COALESCE(approval_status, 'approved') AS approval_status
     FROM companies WHERE id = $1`,
    [companyId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  const status = r.billing_status as BillingStatus;
  const hasSubscription = !!r.stripe_subscription_id;
  const paymentRequired = !!r.billing_deactivated_at;
  const canceledButPaidThrough =
    status === 'canceled' &&
    !paymentRequired &&
    r.current_period_end &&
    new Date(r.current_period_end).getTime() > Date.now();
  return {
    status,
    trialEndsAt: toIso(r.trial_ends_at),
    currentPeriodEnd: toIso(r.current_period_end),
    graceEndsAt: toIso(r.grace_ends_at),
    cancelAtPeriodEnd: !!r.cancel_at_period_end,
    hasSubscription,
    // No card is required during the approved trial. Payment is required
    // only once the company has actually been billing-deactivated.
    needsPaymentMethod: paymentRequired,
    paymentRequired,
    paymentEnforcementEnabled: !!r.payment_enforcement_enabled,
    plan: r.billing_plan || null,
    plans: billingPlanOptions(),
    billingDeactivatedAt: toIso(r.billing_deactivated_at),
    billingDeactivationReason: r.billing_deactivation_reason || null,
    billingRestoredAt: toIso(r.billing_restored_at),
    manualDeactivated: r.account_status === 'deactivated',
    accessAllowed:
      r.approval_status === 'approved' &&
      r.account_status !== 'deactivated' &&
      !paymentRequired,
  };
}

export function billingWritesAllowed(info: BillingInfo): boolean {
  if (!info.accessAllowed) return false;
  if (writesAllowed(info.status)) return true;
  return (
    info.status === 'canceled' &&
    !!info.currentPeriodEnd &&
    new Date(info.currentPeriodEnd).getTime() > Date.now()
  );
}

/**
 * Global write gate for /api mutations. Auth and billing endpoints are
 * exempt so a billing-locked owner can still pay. Reads are handled by the
 * company access gate when payment deactivation applies.
 */
export function billingWriteGate(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
    next();
    return;
  }
  const p = req.path || '';
  if (p.startsWith('/auth') || p.startsWith('/billing')) {
    next();
    return;
  }
  const companyId = req.session?.companyId;
  if (!companyId) {
    next();
    return;
  }
  loadBillingInfo(companyId)
    .then((info) => {
      if (!info) {
        next();
        return;
      }
      if (!billingWritesAllowed(info)) {
        res.status(402).json({
          error: info.paymentRequired
            ? 'Payment is required to restore this company account.'
            : 'Your workspace billing needs attention. Please update your payment method to keep making changes.',
          billingStatus: info.status,
          needsPaymentMethod: info.needsPaymentMethod,
          paymentRequired: info.paymentRequired,
        });
        return;
      }
      next();
    })
    .catch((err) => {
      console.error('[billing] write gate check failed:', err);
      next();
    });
}
