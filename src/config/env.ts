import { z } from 'zod';

const bool = z
  .enum(['true', 'false', ''])
  .default('false')
  .transform((v) => v === 'true');

const csv = z
  .string()
  .default('')
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

/**
 * Every environment variable the API reads, validated once at startup.
 * The process refuses to boot on a missing or weak secret (no insecure defaults).
 */
/** An optional public URL; an empty value (`KEY=`) counts as not set. */
const optionalUrl = z.preprocess((v) => (v === '' ? undefined : v), z.url({ protocol: /^https?$/ }).optional());

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),

    DATABASE_URL: z.string().startsWith('postgresql://'),

    JWT_ACCESS_SECRET: z.string().min(64, 'JWT_ACCESS_SECRET must be at least 64 characters'),
    JWT_ISSUER: z.string().min(1),
    JWT_AUDIENCE: z.string().min(1),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(60).default(30),

    OTP_PEPPER: z.string().min(32, 'OTP_PEPPER must be at least 32 characters'),

    /** 32 random bytes, base64url. Encrypts sensitive fields at rest (bank IBANs). */
    DATA_ENCRYPTION_KEY: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/, 'DATA_ENCRYPTION_KEY must be 32 random bytes in base64url (43 characters)'),

    CORS_ORIGINS: csv.pipe(z.array(z.url({ protocol: /^https?$/ }))),
    TRUST_PROXY: z.string().default(''),

    UPLOAD_DIR: z.string().min(1).default('./uploads'),

    /** The customer website (Next.js), e.g. https://sanadcar.sa. Payment links for guest invoices point to it. */
    PUBLIC_WEB_URL: optionalUrl,

    // The SMS OTP provider key (Authentica) is set from the dashboard and stored encrypted in the DB.

    /** The API's public base URL, e.g. https://sanadcar.sa (no /api/v1). Telr's webhook (transaction advice) is sent there. */
    PUBLIC_API_URL: optionalUrl,

    /** mock = demo charges (development only); telr = Telr gateway (keys set from the dashboard). */
    PAYMENT_PROVIDER: z.enum(['mock', 'telr']).default('mock'),
    ALLOW_MOCK_PROVIDERS: bool,
  })
  .superRefine((env, ctx) => {
    // The payment gateway and the website URL can be set from the dashboard, so they are checked when a
    // payment starts (PaymentGateway), not here: the API must start to let staff configure them.
    if (env.NODE_ENV !== 'production') return;
    if (env.PUBLIC_API_URL?.startsWith('http://')) {
      ctx.addIssue({ code: 'custom', message: 'PUBLIC_API_URL must use https in production' });
    }
    if (env.PUBLIC_WEB_URL?.startsWith('http://')) {
      ctx.addIssue({ code: 'custom', message: 'PUBLIC_WEB_URL must use https in production' });
    }
    if (env.CORS_ORIGINS.some((o) => o.startsWith('http://'))) {
      ctx.addIssue({ code: 'custom', message: 'CORS_ORIGINS must use https in production' });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Used by ConfigModule.forRoot({ validate }). Error output names variables but never prints values. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}
