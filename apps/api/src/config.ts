function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export const config = {
  databaseUrl: env('DATABASE_URL', 'postgres://toonforge:toonforge@localhost:5432/toonforge'),
  sessionSecret: env('SESSION_SECRET', 'dev-only-secret'),
  webOrigin: env('WEB_ORIGIN', 'http://localhost:3000'),
  port: Number(env('API_PORT', '4000')),
  secureCookies: process.env.NODE_ENV === 'production',
  s3: {
    endpoint: process.env.S3_ENDPOINT,
    region: env('S3_REGION', 'us-east-1'),
    bucket: env('S3_BUCKET', 'toonforge-assets'),
    accessKeyId: env('S3_ACCESS_KEY', 'toonforge'),
    secretAccessKey: env('S3_SECRET_KEY', 'toonforge-secret'),
  },
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY ?? '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
    prices: {
      starter_month: process.env.STRIPE_PRICE_STARTER_MONTH ?? '',
      starter_year: process.env.STRIPE_PRICE_STARTER_YEAR ?? '',
      creator_month: process.env.STRIPE_PRICE_CREATOR_MONTH ?? '',
      creator_year: process.env.STRIPE_PRICE_CREATOR_YEAR ?? '',
    } as Record<string, string>,
  },
  trialDays: 7,
};
