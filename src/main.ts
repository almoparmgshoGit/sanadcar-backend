import { ConsoleLogger, StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { AppModule } from './app.module.js';
import { API_PREFIX } from './common/constants.js';
import { enforceContentType, rejectPrototypeKeys, requestContext } from './common/http/security.middleware.js';
import type { Env } from './config/env.js';

async function bootstrap() {
  const isProd = process.env.NODE_ENV === 'production';
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: new ConsoleLogger({ json: isProd, colors: !isProd }),
  });
  const config = app.get(ConfigService<Env, true>);

  const trustProxy = config.get('TRUST_PROXY', { infer: true });
  if (trustProxy) app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
  app.set('x-powered-by', false);
  app.set('etag', false);
  // Express 5 default: flat query strings only (no nested objects → no query-based prototype pollution).
  app.set('query parser', 'simple');

  app.use(requestContext);
  app.use(
    helmet({
      // JSON API: nothing may be rendered, framed or scripted from our responses.
      contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      frameguard: { action: 'deny' },
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
    }),
  );

  // CORS is off unless exact origins are configured (the native app doesn't need it). Never "*".
  const origins = config.get('CORS_ORIGINS', { infer: true });
  if (origins.length) {
    app.enableCors({
      origin: origins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
      exposedHeaders: ['X-Request-Id'],
      credentials: false,
      maxAge: 600,
    });
  }

  const TELR_ADVICE_PATH = new RegExp(`^/${API_PREFIX}/payments/telr/advice$`);
  // The only routes that accept multipart uploads (exact paths; ids must be UUIDs).
  const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  app.use(
    enforceContentType([
      new RegExp(`^/${API_PREFIX}/trader/shop/photos$`),
      new RegExp(`^/${API_PREFIX}/admin/shops/${UUID}/photos$`),
      new RegExp(`^/${API_PREFIX}/admin/banners/${UUID}/image$`),
    ],
    [TELR_ADVICE_PATH]),
  );
  // Small JSON bodies only; strict mode accepts objects/arrays only; prototype keys are rejected.
  app.useBodyParser('json', { limit: '100kb', strict: true, reviver: rejectPrototypeKeys });
  // Form bodies reach only Telr's webhook (enforceContentType refuses them everywhere else). Flat keys only.
  app.useBodyParser('urlencoded', { limit: '20kb', extended: false, parameterLimit: 100 });

  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.enableShutdownHooks();

  const server = await app.listen(config.get('PORT', { infer: true }));
  // Slowloris / slow-body protection.
  // Whole-request limit: long enough for a photo upload on slow mobile data; slow-header attacks are cut by headersTimeout.
  server.requestTimeout = 120_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 5_000;
  server.maxRequestsPerSocket = 1000;
}
await bootstrap();
