// routes/billing.ts — approved-trial billing and Stripe payment activation.
//
// Flow: representative approval starts a 30-day trial with no card upfront.
// At trial end an unpaid marked company is billing-deactivated immediately;
// its owner retains billing-only access to choose Basic/Standard/
// Institutional and pay. Successful Stripe payment restores billing access
// automatically. Failed payment deactivates immediately. Representative
// manual deactivation is separate and is never undone by payment.

import { Router, Request, Response } from 'express';
import Stripe from 'stripe';
import { query } from '../db';
import { requireAuth, requireRole } from '../middleware/auth';
import {
  loadBillingInfo,
  billingWritesAllowed,
  BillingStatus,
} from '../middleware/billing';
import {
  getStripe,
  appBaseUrl,
  billingPlanPriceId,
  isBillingPlan,
  BillingPlan,
} from '../util/stripe';
import {
  deactivateCompanyForBilling,
  enforceAllCompanyBillingDeadlines,
  getCompanyBillingState,
  restoreCompanyBilling,
  BillingDeactivationReason,
} from '../util/billingAccess';

export const billingRouter = Router();

async function findCompanyByCustomer(customerId: string): Promise<string | null> {
  const { rows } = await query('SELECT id FROM companies WHERE stripe_customer_id = $1', [
    customerId,
  ]);
  return rows.length ? rows[0].id : null;
}

async function findCompanyBySubscription(subscriptionId: string): Promise<string | null> {
  const { rows } = await query(
    'SELECT id FROM companies WHERE stripe_subscription_id = $1',
    [subscriptionId]
  );
  return rows.length ? rows[0].id : null;
}

async function setBilling(
  companyId: string,
  patch: {
    status?: BillingStatus;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
    trialEndsAt?: Date | null;
    currentPeriodEnd?: Date | null;
    graceEndsAt?: Date | null;
    cancelAtPeriodEnd?: boolean;
    plan?: BillingPlan | null;
    paymentEnforcementEnabled?: boolean;
  }
): Promise<void> {
  const sets: string[] = ['billing_updated_at = now()'];
  const vals: any[] = [];
  let i = 1;
  const push = (col: string, v: any) => {
    sets.push(`${col} = $${i++}`);
    vals.push(v);
  };
  if (patch.status !== undefined) push('billing_status', patch.status);
  if (patch.stripeCustomerId !== undefined) push('stripe_customer_id', patch.stripeCustomerId);
  if (patch.stripeSubscriptionId !== undefined)
    push('stripe_subscription_id', patch.stripeSubscriptionId);
  if (patch.trialEndsAt !== undefined) push('trial_ends_at', patch.trialEndsAt);
  if (patch.currentPeriodEnd !== undefined) push('current_period_end', patch.currentPeriodEnd);
  if (patch.graceEndsAt !== undefined) push('grace_ends_at', patch.graceEndsAt);
  if (patch.cancelAtPeriodEnd !== undefined) push('cancel_at_period_end', patch.cancelAtPeriodEnd);
  if (patch.plan !== undefined) push('billing_plan', patch.plan);
  if (patch.paymentEnforcementEnabled !== undefined)
    push('payment_enforcement_enabled', patch.paymentEnforcementEnabled);
  vals.push(companyId);
  await query(`UPDATE companies SET ${sets.join(', ')} WHERE id = $${i}`, vals);
}

function subscriptionPeriodEnd(sub: Stripe.Subscription): Date | null {
  const itemEnd = (sub as any).items?.data?.[0]?.current_period_end;
  const ts = (sub as any).current_period_end || itemEnd;
  return typeof ts === 'number' ? new Date(ts * 1000) : null;
}

function subscriptionTrialEnd(sub: Stripe.Subscription): Date | null {
  const ts = (sub as any).trial_end;
  return typeof ts === 'number' ? new Date(ts * 1000) : null;
}

function objectId(value: any): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id || null;
}

function metadataPlan(metadata: any): BillingPlan | null {
  return isBillingPlan(metadata?.plan) ? metadata.plan : null;
}

async function markBillingEvent(
  companyId: string | null,
  event: Stripe.Event
): Promise<void> {
  await query(
    `INSERT INTO stripe_webhook_events
       (event_id, event_type, event_created_at, company_id)
     VALUES ($1, $2, to_timestamp($3), $4)
     ON CONFLICT (event_id) DO NOTHING`,
    [event.id, event.type, event.created || null, companyId]
  );
  if (companyId && event.created) {
    await query(
      `UPDATE companies
          SET billing_last_event_created_at = GREATEST(
                COALESCE(billing_last_event_created_at, to_timestamp($2)),
                to_timestamp($2)
              ),
              billing_last_event_id = CASE
                WHEN billing_last_event_created_at IS NULL
                  OR billing_last_event_created_at <= to_timestamp($2)
                THEN $3 ELSE billing_last_event_id END
        WHERE id = $1`,
      [companyId, event.created, event.id]
    );
  }
}

async function isDuplicateEvent(eventId: string): Promise<boolean> {
  const { rows } = await query(
    'SELECT event_id FROM stripe_webhook_events WHERE event_id = $1',
    [eventId]
  );
  return rows.length > 0;
}

async function isStaleEvent(companyId: string, event: Stripe.Event): Promise<boolean> {
  if (!event.created) return false;
  const state = await getCompanyBillingState(companyId);
  if (!state?.billingLastEventCreatedAt) return false;
  const lastMs = new Date(state.billingLastEventCreatedAt).getTime();
  return event.created * 1000 < lastMs;
}

async function applyPaidSubscription(input: {
  companyId: string;
  customerId?: string | null;
  subscription?: Stripe.Subscription | null;
  plan?: BillingPlan | null;
  source: string;
}): Promise<void> {
  const sub = input.subscription || null;
  await setBilling(input.companyId, {
    status: 'active',
    stripeCustomerId: input.customerId || objectId(sub?.customer) || undefined,
    stripeSubscriptionId: sub?.id || undefined,
    currentPeriodEnd: sub ? subscriptionPeriodEnd(sub) : undefined,
    graceEndsAt: null,
    cancelAtPeriodEnd: sub ? !!sub.cancel_at_period_end : false,
    plan: input.plan || metadataPlan(sub?.metadata) || undefined,
    paymentEnforcementEnabled: true,
  });
  await restoreCompanyBilling({
    companyId: input.companyId,
    source: input.source,
    billingStatus: 'active',
  });
}

async function applyBillingFailure(input: {
  companyId: string;
  reason: BillingDeactivationReason;
  source: string;
  billingStatus: BillingStatus;
  customerId?: string | null;
  subscription?: Stripe.Subscription | null;
  plan?: BillingPlan | null;
}): Promise<void> {
  const state = await getCompanyBillingState(input.companyId);
  if (!state) return;
  // Existing pre-feature companies are not suddenly locked by this build.
  // A company becomes enforced at representative approval or by entering
  // the new plan checkout.
  if (!state.paymentEnforcementEnabled) {
    await setBilling(input.companyId, {
      status: input.billingStatus,
      stripeCustomerId: input.customerId || undefined,
      stripeSubscriptionId: input.subscription?.id || undefined,
      currentPeriodEnd: input.subscription
        ? subscriptionPeriodEnd(input.subscription)
        : undefined,
      cancelAtPeriodEnd: input.subscription
        ? !!input.subscription.cancel_at_period_end
        : undefined,
      plan: input.plan || undefined,
      graceEndsAt: null,
    });
    return;
  }
  await setBilling(input.companyId, {
    stripeCustomerId: input.customerId || undefined,
    stripeSubscriptionId: input.subscription?.id || undefined,
    currentPeriodEnd: input.subscription
      ? subscriptionPeriodEnd(input.subscription)
      : undefined,
    cancelAtPeriodEnd: input.subscription
      ? !!input.subscription.cancel_at_period_end
      : undefined,
    plan: input.plan || undefined,
    graceEndsAt: null,
  });
  await deactivateCompanyForBilling({
    companyId: input.companyId,
    reason: input.reason,
    source: input.source,
    billingStatus: input.billingStatus,
  });
}

async function syncFromSubscription(
  companyId: string,
  sub: Stripe.Subscription,
  source: string
): Promise<void> {
  const customerId = objectId(sub.customer);
  const plan = metadataPlan(sub.metadata);
  const periodEnd = subscriptionPeriodEnd(sub);
  const trialEnd = subscriptionTrialEnd(sub);

  if (sub.status === 'active') {
    await applyPaidSubscription({ companyId, customerId, subscription: sub, plan, source });
    return;
  }

  if (sub.status === 'trialing') {
    await setBilling(companyId, {
      status: 'trial',
      stripeCustomerId: customerId || undefined,
      stripeSubscriptionId: sub.id,
      trialEndsAt: trialEnd || undefined,
      currentPeriodEnd: periodEnd,
      graceEndsAt: null,
      cancelAtPeriodEnd: !!sub.cancel_at_period_end,
      plan: plan || undefined,
      paymentEnforcementEnabled: true,
    });
    // A subscription still reported as trialing after its trial end has not
    // produced a successful payment yet. Lock until Stripe reports active
    // or invoice payment succeeds.
    if (trialEnd && trialEnd.getTime() <= Date.now()) {
      await deactivateCompanyForBilling({
        companyId,
        reason: 'trial_expired',
        source,
        billingStatus: 'payment_required',
      });
    } else {
      await restoreCompanyBilling({ companyId, source, billingStatus: 'trial' });
    }
    return;
  }

  if (sub.status === 'past_due') {
    await applyBillingFailure({
      companyId,
      reason: 'payment_failed',
      source,
      billingStatus: 'past_due',
      customerId,
      subscription: sub,
      plan,
    });
    return;
  }

  if (sub.status === 'unpaid') {
    await applyBillingFailure({
      companyId,
      reason: 'subscription_unpaid',
      source,
      billingStatus: 'payment_required',
      customerId,
      subscription: sub,
      plan,
    });
    return;
  }

  if (sub.status === 'canceled') {
    await setBilling(companyId, {
      status: 'canceled',
      stripeCustomerId: customerId || undefined,
      stripeSubscriptionId: sub.id,
      currentPeriodEnd: periodEnd,
      graceEndsAt: null,
      cancelAtPeriodEnd: false,
      plan: plan || undefined,
    });
    if (!periodEnd || periodEnd.getTime() <= Date.now()) {
      await applyBillingFailure({
        companyId,
        reason: 'subscription_canceled',
        source,
        billingStatus: 'canceled',
        customerId,
        subscription: sub,
        plan,
      });
    }
    return;
  }

  if (
    sub.status === 'incomplete' ||
    sub.status === 'incomplete_expired' ||
    sub.status === 'paused'
  ) {
    await applyBillingFailure({
      companyId,
      reason: 'payment_action_required',
      source,
      billingStatus: 'payment_required',
      customerId,
      subscription: sub,
      plan,
    });
  }
}

// ---------------------------------------------------------------------------
// POST /api/billing/checkout — owner chooses a base plan and pays/restores.
// During an approved trial this is optional early setup: Stripe trial_end is
// the existing trial end, so early card entry does not shorten the trial.
// After trial/payment deactivation there is no new trial.
// ---------------------------------------------------------------------------
billingRouter.post('/checkout', requireAuth, requireRole('owner'), async (req: Request, res: Response) => {
  try {
    const plan = req.body?.plan;
    if (!isBillingPlan(plan)) {
      res.status(400).json({ error: 'Choose Basic, Standard, or Institutional.' });
      return;
    }
    const stripe = getStripe();
    const priceId = billingPlanPriceId(plan);
    if (!stripe || !priceId) {
      res.status(503).json({
        error: 'Online billing is not set up yet. Please contact support to activate your workspace.',
        plan,
      });
      return;
    }

    const companyId = req.session.companyId!;
    const { rows } = await query(
      `SELECT name, stripe_customer_id, stripe_subscription_id, billing_status,
              trial_ends_at, billing_deactivated_at,
              COALESCE(account_status, 'active') AS account_status,
              COALESCE(approval_status, 'approved') AS approval_status
         FROM companies WHERE id = $1`,
      [companyId]
    );
    if (!rows.length) {
      res.status(404).json({ error: 'Company not found.' });
      return;
    }
    const company = rows[0];
    if (company.approval_status !== 'approved') {
      res.status(403).json({ error: 'This company is waiting for representative approval.' });
      return;
    }
    if (company.account_status === 'deactivated') {
      res.status(403).json({
        error: 'This company was deactivated by the Quick Scheduling representative. Payment cannot restore it.',
      });
      return;
    }
    if (company.billing_status === 'active' && company.stripe_subscription_id && !company.billing_deactivated_at) {
      res.status(409).json({
        error: 'This company already has an active paid subscription. Use Manage billing to change it.',
      });
      return;
    }
    if (
      company.stripe_subscription_id &&
      ['past_due', 'payment_required'].includes(company.billing_status)
    ) {
      res.status(409).json({
        error: 'This company already has a subscription with payment due. Use Manage billing to update payment and restore access.',
      });
      return;
    }

    const { rows: urows } = await query('SELECT email FROM users WHERE id = $1', [
      req.session.userId,
    ]);
    const ownerEmail = urows.length ? urows[0].email : undefined;

    let customerId: string | null = company.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        name: company.name,
        email: ownerEmail,
        metadata: { companyId },
      });
      customerId = customer.id;
      await setBilling(companyId, { stripeCustomerId: customerId });
    }

    const trialEndsAt = company.trial_ends_at ? new Date(company.trial_ends_at) : null;
    const earlyTrialSetup =
      company.billing_status === 'trial' &&
      !company.billing_deactivated_at &&
      trialEndsAt &&
      trialEndsAt.getTime() > Date.now() + 60_000;

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      excluded_payment_method_types: ['cashapp', 'klarna', 'amazon_pay'],
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: {
        ...(earlyTrialSetup
          ? { trial_end: Math.floor(trialEndsAt.getTime() / 1000) }
          : {}),
        metadata: { companyId, plan },
      },
      metadata: { companyId, plan },
      success_url: `${appBaseUrl()}/app.html?billing=success`,
      cancel_url: `${appBaseUrl()}/app.html?billing=cancelled`,
    });

    // Entering the new checkout opts an existing company into the new
    // payment-enforcement flow. New approved companies are already marked.
    await setBilling(companyId, {
      plan,
      paymentEnforcementEnabled: true,
      stripeCustomerId: customerId,
    });
    res.json({ url: session.url, plan });
  } catch (err) {
    console.error('[billing] checkout failed:', err);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// GET /api/billing/status — owner only; employees never see billing controls.
billingRouter.get('/status', requireAuth, requireRole('owner'), async (req: Request, res: Response) => {
  const info = await loadBillingInfo(req.session.companyId!);
  if (!info) {
    res.status(404).json({ error: 'Company not found.' });
    return;
  }
  res.json({ ...info, writesAllowed: billingWritesAllowed(info) });
});

// POST /api/billing/portal — Stripe-hosted billing portal (update card/cancel).
billingRouter.post('/portal', requireAuth, requireRole('owner'), async (req: Request, res: Response) => {
  try {
    const stripe = getStripe();
    if (!stripe) {
      res.status(503).json({ error: 'Online billing is not set up yet.' });
      return;
    }
    const { rows } = await query(
      `SELECT stripe_customer_id,
              COALESCE(account_status, 'active') AS account_status
         FROM companies WHERE id = $1`,
      [req.session.companyId]
    );
    if (rows[0]?.account_status === 'deactivated') {
      res.status(403).json({
        error: 'This company was deactivated by the Quick Scheduling representative. Payment cannot restore it.',
      });
      return;
    }
    const customerId: string | null = rows.length ? rows[0].stripe_customer_id : null;
    if (!customerId) {
      res.status(400).json({ error: 'No billing account yet. Please choose a plan and complete checkout first.' });
      return;
    }
    const portal = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${appBaseUrl()}/app.html`,
    });
    res.json({ url: portal.url });
  } catch (err) {
    console.error('[billing] portal failed:', err);
    res.status(500).json({ error: 'Could not open the billing portal. Please try again.' });
  }
});

async function resolveEventCompany(event: Stripe.Event): Promise<string | null> {
  const obj: any = event.data.object;
  const metadataCompanyId = obj?.metadata?.companyId;
  if (metadataCompanyId) return metadataCompanyId;
  const subscriptionId =
    event.type.startsWith('customer.subscription.')
      ? obj?.id
      : objectId(obj?.subscription) || objectId(obj?.parent?.subscription_details?.subscription);
  if (subscriptionId) {
    const bySubscription = await findCompanyBySubscription(subscriptionId);
    if (bySubscription) return bySubscription;
  }
  const customerId = objectId(obj?.customer);
  return customerId ? findCompanyByCustomer(customerId) : null;
}

// Webhook — mounted with express.raw() in index.ts.
export async function handleBillingWebhook(req: Request, res: Response): Promise<void> {
  const stripe = getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !webhookSecret) {
    console.error('[billing] webhook received but Stripe is not configured');
    res.status(500).send('billing not configured');
    return;
  }
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'] as string,
      webhookSecret
    );
  } catch (err: any) {
    console.error('[billing] webhook signature verification failed:', err.message);
    res.status(400).send('invalid signature');
    return;
  }

  try {
    if (await isDuplicateEvent(event.id)) {
      res.json({ received: true, duplicate: true });
      return;
    }

    const companyId = await resolveEventCompany(event);
    if (companyId && (await isStaleEvent(companyId, event))) {
      await markBillingEvent(companyId, event);
      res.json({ received: true, stale: true });
      return;
    }

    const source = `stripe_webhook:${event.type}`;
    switch (event.type) {
      case 'checkout.session.completed': {
        const s = event.data.object as Stripe.Checkout.Session;
        const customerId = objectId(s.customer);
        const subscriptionId = objectId(s.subscription);
        const plan = metadataPlan(s.metadata);
        if (companyId && customerId && subscriptionId) {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          if (sub.status === 'active' || s.payment_status === 'paid') {
            await applyPaidSubscription({
              companyId,
              customerId,
              subscription: sub,
              plan,
              source,
            });
          } else {
            await syncFromSubscription(companyId, sub, source);
            if (plan) await setBilling(companyId, { plan, paymentEnforcementEnabled: true });
          }
        }
        break;
      }
      case 'invoice.payment_succeeded': {
        const inv = event.data.object as Stripe.Invoice;
        if (!companyId) break;
        const customerId = objectId(inv.customer);
        const subscriptionId =
          objectId((inv as any).subscription) ||
          objectId((inv as any).parent?.subscription_details?.subscription);
        let sub: Stripe.Subscription | null = null;
        if (subscriptionId) {
          try {
            sub = await stripe.subscriptions.retrieve(subscriptionId);
          } catch {
            sub = null;
          }
        }
        const amountPaid = Number((inv as any).amount_paid || 0);
        // A $0 trial invoice is also "paid" in Stripe; it must not mark the
        // company paid/active before the first real charge succeeds.
        if (amountPaid > 0 || sub?.status === 'active') {
          await applyPaidSubscription({
            companyId,
            customerId,
            subscription: sub,
            plan: metadataPlan((inv as any).metadata) || metadataPlan(sub?.metadata),
            source,
          });
        }
        break;
      }
      case 'invoice.payment_failed':
      case 'invoice.payment_action_required': {
        const inv = event.data.object as Stripe.Invoice;
        if (!companyId) break;
        const customerId = objectId(inv.customer);
        const subscriptionId =
          objectId((inv as any).subscription) ||
          objectId((inv as any).parent?.subscription_details?.subscription);
        let sub: Stripe.Subscription | null = null;
        if (subscriptionId) {
          try {
            sub = await stripe.subscriptions.retrieve(subscriptionId);
          } catch {
            sub = null;
          }
        }
        // Out-of-order guard: a stale failure must not lock a company whose
        // live subscription is already active after a later success.
        if (sub?.status === 'active') {
          await applyPaidSubscription({
            companyId,
            customerId,
            subscription: sub,
            plan: metadataPlan(sub.metadata),
            source: `${source}:live_subscription_active`,
          });
          break;
        }
        await applyBillingFailure({
          companyId,
          reason:
            event.type === 'invoice.payment_action_required'
              ? 'payment_action_required'
              : 'payment_failed',
          source,
          billingStatus:
            event.type === 'invoice.payment_action_required'
              ? 'payment_required'
              : 'past_due',
          customerId,
          subscription: sub,
          plan: metadataPlan(sub?.metadata),
        });
        break;
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription;
        if (companyId) await syncFromSubscription(companyId, sub, source);
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        if (companyId) {
          await syncFromSubscription(
            companyId,
            { ...sub, status: 'canceled' } as Stripe.Subscription,
            source
          );
        }
        break;
      }
      default:
        break;
    }

    await markBillingEvent(companyId, event);
    res.json({ received: true });
  } catch (err) {
    console.error('[billing] webhook handler failed:', err);
    res.status(500).send('handler error');
  }
}

/**
 * Reconcile marked companies. Trial/cancellation deadlines are local and do
 * not depend on Stripe being configured. Stripe subscription state is also
 * refreshed when available.
 */
export async function syncBillingOnce(): Promise<void> {
  await enforceAllCompanyBillingDeadlines('billing_reconciliation');

  const stripe = getStripe();
  if (!stripe) return;
  const { rows } = await query(
    `SELECT id, stripe_subscription_id
       FROM companies
      WHERE stripe_subscription_id IS NOT NULL
        AND COALESCE(payment_enforcement_enabled, false) = true
        AND billing_status IN ('trial','active','past_due','payment_required','canceled')`
  );
  for (const r of rows) {
    try {
      const sub = await stripe.subscriptions.retrieve(r.stripe_subscription_id);
      await syncFromSubscription(r.id, sub, 'billing_reconciliation');
    } catch (err) {
      console.error(`[billing] sync failed for company ${r.id}:`, (err as Error).message);
    }
  }
  await enforceAllCompanyBillingDeadlines('billing_reconciliation');
}

let deadlineTimer: NodeJS.Timeout | null = null;
let stripeSyncTimer: NodeJS.Timeout | null = null;
export function startBillingSync(): void {
  if (deadlineTimer || stripeSyncTimer) return;
  const configuredInterval = Number(process.env.BILLING_DEADLINE_INTERVAL_MS || 60_000);
  const deadlineInterval = Number.isFinite(configuredInterval)
    ? Math.min(60_000, Math.max(1_000, configuredInterval))
    : 60_000;

  const runDeadlines = () => {
    enforceAllCompanyBillingDeadlines('billing_reconciliation').catch((e) =>
      console.error('[billing] deadline reconciliation failed:', e)
    );
  };
  setTimeout(runDeadlines, Math.min(5_000, deadlineInterval));
  deadlineTimer = setInterval(runDeadlines, deadlineInterval);

  const runStripeSync = () => {
    syncBillingOnce().catch((e) => console.error('[billing] Stripe sync failed:', e));
  };
  setTimeout(runStripeSync, 60_000);
  stripeSyncTimer = setInterval(runStripeSync, 5 * 60 * 1000);
  console.log('[billing] payment deadline + Stripe reconciliation scheduled');
}
