/**
 * One-time Stripe setup: products and prices for Starter and Creator (monthly and yearly), a customer portal
 * that lets subscribers switch plans or cancel, and the webhook endpoint. Safe to run again: everything is
 * found by lookup key or URL before anything is created.
 *
 *   STRIPE_SECRET_KEY=sk_test_... pnpm --filter @toonforge/api stripe:setup -- --webhook-url https://api.example.com/v1/webhooks/stripe
 *
 * Prints the STRIPE_PRICE_* values to put in the API's environment. When it creates the webhook endpoint, the
 * signing secret is written to .stripe-webhook-secret (git-ignored), never printed. Prices come from the plans table seed: Starter $9.99/mo or $99.90/yr, Creator $24.99/mo or $249.90/yr.
 */
import { writeFileSync } from 'node:fs';
import Stripe from 'stripe';

const PLANS = [
  { id: 'starter', name: 'ToonForge Starter', month: 999, year: 9990 },
  { id: 'creator', name: 'ToonForge Creator', month: 2499, year: 24990 },
] as const;

const EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
];

async function main() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('Set STRIPE_SECRET_KEY first (a test-mode key, sk_test_..., while trying things out).');
  const args = process.argv.slice(2);
  const webhookUrl = args.includes('--webhook-url') ? args[args.indexOf('--webhook-url') + 1] : undefined;
  const portalReturn = process.env.WEB_ORIGIN ? `${process.env.WEB_ORIGIN}/settings/billing` : undefined;
  const stripe = new Stripe(key);
  console.log(key.startsWith('sk_live_') ? 'Stripe LIVE mode' : 'Stripe test mode');

  const env: Record<string, string> = {};
  const byProduct: Record<string, string[]> = {};
  for (const plan of PLANS) {
    const found = await stripe.products.search({ query: `metadata['toonforge_plan']:'${plan.id}'` });
    const product = found.data[0] ?? (await stripe.products.create({ name: plan.name, metadata: { toonforge_plan: plan.id } }));
    byProduct[product.id] = [];
    for (const interval of ['month', 'year'] as const) {
      const lookup = `toonforge_${plan.id}_${interval}`;
      const existing = (await stripe.prices.list({ lookup_keys: [lookup], active: true })).data[0];
      const amount = plan[interval];
      const price = existing && existing.unit_amount === amount
        ? existing
        : await stripe.prices.create({
          product: product.id, currency: 'usd', unit_amount: amount, recurring: { interval },
          lookup_key: lookup, transfer_lookup_key: true, metadata: { toonforge_plan: plan.id },
        });
      env[`STRIPE_PRICE_${plan.id.toUpperCase()}_${interval.toUpperCase()}`] = price.id;
      byProduct[product.id]!.push(price.id);
    }
  }

  // Customer portal: switch between Starter and Creator (monthly or yearly), update the card, cancel at period end.
  const portal: Stripe.BillingPortal.ConfigurationCreateParams = {
    business_profile: { headline: 'Manage your ToonForge Studio plan' },
    default_return_url: portalReturn,
    features: {
      customer_update: { enabled: true, allowed_updates: ['email', 'address'] },
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: { enabled: true, mode: 'at_period_end' },
      subscription_update: {
        enabled: true,
        default_allowed_updates: ['price'],
        proration_behavior: 'create_prorations',
        products: Object.entries(byProduct).map(([product, prices]) => ({ product, prices })),
      },
    },
  };
  const configs = await stripe.billingPortal.configurations.list({ is_default: true, limit: 1 });
  if (configs.data[0]) await stripe.billingPortal.configurations.update(configs.data[0].id, portal);
  else await stripe.billingPortal.configurations.create(portal);
  console.log('Customer portal configured.');

  if (webhookUrl) {
    const hooks = await stripe.webhookEndpoints.list({ limit: 100 });
    const hook = hooks.data.find((h) => h.url === webhookUrl);
    if (hook) {
      await stripe.webhookEndpoints.update(hook.id, { enabled_events: EVENTS });
      console.log(`Webhook endpoint already exists (${hook.id}); keep its current signing secret.`);
    } else {
      const created = await stripe.webhookEndpoints.create({ url: webhookUrl, enabled_events: EVENTS });
      writeFileSync('.stripe-webhook-secret', `STRIPE_WEBHOOK_SECRET=${created.secret ?? ''}\n`, { mode: 0o600 });
      console.log('Webhook endpoint created. Its signing secret is in .stripe-webhook-secret: copy it to STRIPE_WEBHOOK_SECRET, then delete the file.');
    }
  }

  console.log('\nAdd these to the API environment (price ids are not secret):');
  for (const [k, v] of Object.entries(env)) console.log(`${k}=${v}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
