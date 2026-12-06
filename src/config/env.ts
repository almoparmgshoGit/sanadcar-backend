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

/** Empty string = not set. */
const optional = <T extends z.ZodType<string>>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

/**
 * Every environment variable the API reads, validated once at startup.
 * The process refuses to boot on a missing or weak secret (no insecure defaults).
 */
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

    /**
     * WhatsApp Cloud API (Meta) for reverse OTP. All optional in development (use the dashboard's
     * development mode instead); required in production unless ALLOW_MOCK_PROVIDERS=true.
     */
    WHATSAPP_PHONE_NUMBER_ID: optional(z.string().regex(/^\d{5,30}$/, 'must be the numeric phone number id')),
    WHATSAPP_ACCESS_TOKEN: optional(z.string().min(20).max(1000)),
    /** Meta app secret: verifies the X-Hub-Signature-256 of every webhook call. */
    WHATSAPP_APP_SECRET: optional(z.string().min(16).max(200)),
    /** Our own random string, typed into Meta's webhook setup (subscription handshake). */
    WHATSAPP_VERIFY_TOKEN: optional(z.string().min(32, 'WHATSAPP_VERIFY_TOKEN must be at least 32 characters').max(200)),
    /** Our WhatsApp number in international format without "+" (e.g. 9665XXXXXXXX), used in wa.me links. */
    WHATSAPP_BUSINESS_NUMBER: optional(z.string().regex(/^[1-9]\d{7,14}$/, 'digits only, international format without +')),
    WHATSAPP_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default('v23.0'),

    PAYMENT_PROVIDER: z.enum(['mock']).default('mock'),
    ALLOW_MOCK_PROVIDERS: bool,
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    if (!env.ALLOW_MOCK_PROVIDERS && env.PAYMENT_PROVIDER === 'mock') {
      ctx.addIssue({ code: 'custom', message: 'Mock payment provider is not allowed in production (set a real provider)' });
    }
    const whatsapp = [
      'WHATSAPP_PHONE_NUMBER_ID',
      'WHATSAPP_ACCESS_TOKEN',
      'WHATSAPP_APP_SECRET',
      'WHATSAPP_VERIFY_TOKEN',
      'WHATSAPP_BUSINESS_NUMBER',
    ] as const;
    if (!env.ALLOW_MOCK_PROVIDERS) {
      for (const key of whatsapp) {
        if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required in production (WhatsApp OTP)' });
      }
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
