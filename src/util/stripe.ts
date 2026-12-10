// util/stripe.ts — Stripe SDK singleton and plan price configuration.
// Stripe remains test/sandbox until separately authorized. The old single
// STRIPE_PRICE_ID ($149) is intentionally not used as a fallback.

import Stripe from 'stripe';

let stripe: Stripe | null = null;

export type BillingPlan = 'basic' | 'standard' | 'institutional';

export const BILLING_PLANS: Array<{
  id: BillingPlan;
  name: string;
  amountCents: number;
  amountLabel: string;
  envName: string;
}> = [
  {
    id: 'basic',
    name: 'Basic',
    amountCents: 2000,
    amountLabel: '$20/month',
    envName: 'STRIPE_PRICE_BASIC',
  },
  {
    id: 'standard',
    name: 'Standard',
    amountCents: 4900,
    amountLabel: '$49/month',
    envName: 'STRIPE_PRICE_STANDARD',
  },
  {
    id: 'institutional',
    name: 'Institutional',
    amountCents: 29900,
    amountLabel: '$299/month',
    envName: 'STRIPE_PRICE_INSTITUTIONAL',
  },
];

export function isBillingPlan(value: unknown): value is BillingPlan {
  return value === 'basic' || value === 'standard' || value === 'institutional';
}

export function billingPlanPriceId(plan: BillingPlan): string | null {
  const config = BILLING_PLANS.find((p) => p.id === plan);
  if (!config) return null;
  return process.env[config.envName]?.trim() || null;
}

export function billingPlanOptions() {
  return BILLING_PLANS.map((plan) => ({
    id: plan.id,
    name: plan.name,
    amountCents: plan.amountCents,
    amountLabel: plan.amountLabel,
    configured: !!billingPlanPriceId(plan.id),
  }));
}

export function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (!stripe) {
    const options: Stripe.StripeConfig = { apiVersion: '2026-09-30.endive' };
    // Fixture-only Stripe stub support. Never honor a custom API host in
    // production; real deployments always use Stripe's API.
    if (process.env.NODE_ENV !== 'production' && process.env.STRIPE_API_HOST) {
      options.host = process.env.STRIPE_API_HOST;
      options.protocol = (process.env.STRIPE_API_PROTOCOL as 'http' | 'https') || 'http';
      if (process.env.STRIPE_API_PORT) options.port = Number(process.env.STRIPE_API_PORT);
    }
    stripe = new Stripe(key, options);
  }
  return stripe;
}

export function stripeConfigured(): boolean {
  return !!process.env.STRIPE_SECRET_KEY;
}

/** Base URL of this app, for Stripe redirect URLs. */
export function appBaseUrl(): string {
  return (
    process.env.APP_BASE_URL ||
    process.env.APP_URL ||
    (process.env.NODE_ENV === 'production'
      ? 'https://quick-scheduling.onrender.com'
      : 'http://localhost:3000')
  ).replace(/\/$/, '');
}
