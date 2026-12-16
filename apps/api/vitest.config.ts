import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 15000,
    // Stripe in tests: signatures are made locally with this secret; no request reaches Stripe.
    env: {
      STRIPE_SECRET_KEY: 'sk_test_dummy_for_tests',
      STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
      STRIPE_PRICE_STARTER_MONTH: 'price_starter_month',
      STRIPE_PRICE_STARTER_YEAR: 'price_starter_year',
      STRIPE_PRICE_CREATOR_MONTH: 'price_creator_month',
      STRIPE_PRICE_CREATOR_YEAR: 'price_creator_year',
    },
  },
});
