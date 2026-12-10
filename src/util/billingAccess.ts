import { query } from '../db.js';

export type BillingDeactivationReason =
  | 'trial_expired'
  | 'payment_failed'
  | 'subscription_unpaid'
  | 'subscription_canceled'
  | 'payment_action_required';

export interface CompanyBillingState {
  id: string;
  approvalStatus: string;
  accountStatus: string;
  billingStatus: string;
  trialEndsAt: Date | string | null;
  currentPeriodEnd: Date | string | null;
  cancelAtPeriodEnd: boolean;
  paymentEnforcementEnabled: boolean;
  billingPlan: string | null;
  billingDeactivatedAt: Date | string | null;
  billingDeactivationReason: BillingDeactivationReason | null;
  billingDeactivationSource: string | null;
  billingRestoredAt: Date | string | null;
  billingRestorationSource: string | null;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  billingLastEventCreatedAt: Date | string | null;
  billingLastEventId: string | null;
}

const SELECT_STATE = `
  SELECT id,
         COALESCE(approval_status, 'approved') AS "approvalStatus",
         COALESCE(account_status, 'active') AS "accountStatus",
         billing_status AS "billingStatus",
         trial_ends_at AS "trialEndsAt",
         current_period_end AS "currentPeriodEnd",
         COALESCE(cancel_at_period_end, false) AS "cancelAtPeriodEnd",
         COALESCE(payment_enforcement_enabled, false) AS "paymentEnforcementEnabled",
         billing_plan AS "billingPlan",
         billing_deactivated_at AS "billingDeactivatedAt",
         billing_deactivation_reason AS "billingDeactivationReason",
         billing_deactivation_source AS "billingDeactivationSource",
         billing_restored_at AS "billingRestoredAt",
         billing_restoration_source AS "billingRestorationSource",
         stripe_customer_id AS "stripeCustomerId",
         stripe_subscription_id AS "stripeSubscriptionId",
         billing_last_event_created_at AS "billingLastEventCreatedAt",
         billing_last_event_id AS "billingLastEventId"
    FROM companies`;

export async function getCompanyBillingState(
  companyId: string | null | undefined
): Promise<CompanyBillingState | null> {
  if (!companyId) return null;
  const { rows } = await query(`${SELECT_STATE} WHERE id = $1`, [companyId]);
  return rows.length ? (rows[0] as CompanyBillingState) : null;
}

export async function revokeCompanySessions(companyIds: string[]): Promise<void> {
  const ids = [...new Set(companyIds.filter(Boolean))];
  if (!ids.length) return;
  await query(
    `DELETE FROM sessions
      WHERE sess ->> 'companyId' = ANY($1::text[])
         OR sess ->> 'homeCompanyId' = ANY($1::text[])
         OR sess ->> 'userId' IN (
              SELECT id::text FROM users WHERE company_id = ANY($2::uuid[])
            )`,
    [ids, ids]
  );
}

export function billingDeactivationMessage(reason?: string | null): string {
  if (reason === 'payment_failed' || reason === 'subscription_unpaid') {
    return 'Payment failed, so this company account has been deactivated. The company owner can sign in to Billing to pay and restore access.';
  }
  if (reason === 'subscription_canceled') {
    return 'The paid subscription has ended, so this company account has been deactivated. The company owner can sign in to Billing to pay and restore access.';
  }
  return 'Your 30-day free trial has ended and payment is required. This company account has been deactivated until payment is completed. The company owner can sign in to Billing to pay and restore access.';
}

/**
 * Billing-lock one company. This deliberately does not touch
 * account_status, which is reserved for representative manual
 * deactivation. Existing workspace sessions are revoked; the owner may
 * sign in again into the billing-only gate.
 */
export async function deactivateCompanyForBilling(input: {
  companyId: string;
  reason: BillingDeactivationReason;
  source: string;
  billingStatus?: string;
  revokeSessions?: boolean;
}): Promise<boolean> {
  const { rows } = await query(
    `UPDATE companies
        SET billing_status = COALESCE($4, billing_status),
            billing_deactivated_at = COALESCE(billing_deactivated_at, now()),
            billing_deactivation_reason = $2,
            billing_deactivation_source = $3,
            billing_updated_at = now(),
            grace_ends_at = NULL
      WHERE id = $1
        AND COALESCE(payment_enforcement_enabled, false) = true
        AND COALESCE(approval_status, 'approved') = 'approved'
      RETURNING id, billing_deactivated_at`,
    [input.companyId, input.reason, input.source, input.billingStatus || null]
  );
  if (!rows.length) return false;
  if (input.revokeSessions !== false) {
    await revokeCompanySessions([input.companyId]);
  }
  return true;
}

/** Restore only the billing lock; manual deactivation remains untouched. */
export async function restoreCompanyBilling(input: {
  companyId: string;
  source: string;
  billingStatus?: string;
}): Promise<boolean> {
  const { rows } = await query(
    `UPDATE companies
        SET billing_status = COALESCE($3, billing_status),
            billing_deactivated_at = NULL,
            billing_deactivation_reason = NULL,
            billing_deactivation_source = NULL,
            billing_restored_at = now(),
            billing_restoration_source = $2,
            billing_updated_at = now(),
            grace_ends_at = NULL
      WHERE id = $1
      RETURNING id`,
    [input.companyId, input.source, input.billingStatus || null]
  );
  return rows.length > 0;
}

function timeMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Backstop used by login/API gates and the periodic job. Only companies
 * explicitly marked at representative approval (or by completing the new
 * checkout) are enforced.
 */
export async function enforceCompanyBillingDeadline(
  companyId: string,
  source = 'billing_reconciliation'
): Promise<CompanyBillingState | null> {
  const state = await getCompanyBillingState(companyId);
  if (!state) return null;
  if (
    !state.paymentEnforcementEnabled ||
    state.approvalStatus !== 'approved' ||
    state.billingDeactivatedAt
  ) {
    return state;
  }

  const now = Date.now();
  const trialEnd = timeMs(state.trialEndsAt);
  const periodEnd = timeMs(state.currentPeriodEnd);

  if (state.billingStatus === 'trial' && trialEnd !== null && trialEnd <= now) {
    // If the owner voluntarily set up a subscription before trial end,
    // Stripe is attempting the first charge at trial end. The webhook /
    // Stripe reconciliation decides success or failure; do not lock a
    // payer merely because the webhook has not landed in the same minute.
    // A trialing subscription that remains trialing well past trial end is
    // handled by Stripe sync, which retrieves the live subscription.
    if (!state.stripeSubscriptionId) {
      await deactivateCompanyForBilling({
        companyId,
        reason: 'trial_expired',
        source,
        billingStatus: 'payment_required',
      });
      return getCompanyBillingState(companyId);
    }
  }

  if (
    (state.billingStatus === 'canceled' || state.cancelAtPeriodEnd) &&
    periodEnd !== null &&
    periodEnd <= now
  ) {
    await deactivateCompanyForBilling({
      companyId,
      reason: 'subscription_canceled',
      source,
      billingStatus: 'canceled',
    });
    return getCompanyBillingState(companyId);
  }

  return state;
}

export async function enforceAllCompanyBillingDeadlines(
  source = 'billing_reconciliation'
): Promise<number> {
  const { rows } = await query(
    `SELECT id FROM companies
      WHERE COALESCE(payment_enforcement_enabled, false) = true
        AND COALESCE(approval_status, 'approved') = 'approved'
        AND billing_deactivated_at IS NULL
        AND (
          (billing_status = 'trial' AND trial_ends_at IS NOT NULL AND trial_ends_at <= now()
             AND stripe_subscription_id IS NULL)
          OR ((billing_status = 'canceled' OR COALESCE(cancel_at_period_end, false) = true)
             AND current_period_end IS NOT NULL AND current_period_end <= now())
        )`
  );
  let changed = 0;
  for (const row of rows) {
    const before = await getCompanyBillingState(row.id);
    const after = await enforceCompanyBillingDeadline(row.id, source);
    if (!before?.billingDeactivatedAt && after?.billingDeactivatedAt) changed++;
  }
  return changed;
}
