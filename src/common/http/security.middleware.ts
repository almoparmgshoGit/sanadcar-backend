import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { AuthedRequest } from '../auth/decorators.js';
import { cleanForLog } from '../client-meta.js';

const httpLogger = new Logger('HTTP');

/**
 * Request id + access log. The id is always server-generated (a client-supplied X-Request-Id is
 * ignored → no log injection through it). Only method, path (no query string → tokens/PII in URLs
 * never reach logs), status and duration are logged — never headers or bodies.
 */
export function requestContext(req: Request, res: Response, next: NextFunction) {
  const requestId = randomUUID();
  (req as AuthedRequest).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  // API responses are personal data: never store them in browser/proxy/CDN caches
  // (prevents web cache deception/poisoning of authenticated responses).
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const line = `${req.method} ${cleanForLog(req.path, 300)} ${res.statusCode} ${ms.toFixed(0)}ms rid=${requestId}`;
    if (res.statusCode >= 500) httpLogger.error(line);
    else if (res.statusCode >= 400) httpLogger.warn(line);
    else httpLogger.log(line);
  });
  next();
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * Strict Content-Type: requests with a body must be JSON, except the upload routes which must be
 * multipart. Rejects XML, form-encoded, text/plain etc. outright (no XXE / XML injection surface,
 * no "simple request" CSRF-style bodies, no parser confusion).
 */
export function enforceContentType(multipartPaths: RegExp[], formPaths: RegExp[] = []) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!BODY_METHODS.has(req.method)) return next();
    const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
    if (!hasBody) return next();

    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const multipart = multipartPaths.some((re) => re.test(req.path));
    // Form bodies only where a third party can't send JSON (Telr's webhook).
    const form = formPaths.some((re) => re.test(req.path));
    const ok = multipart
      ? type === 'multipart/form-data'
      : form
        ? type === 'application/x-www-form-urlencoded'
        : type === 'application/json';
    if (ok) return next();
    res.status(415).json({ statusCode: 415, error: 'Unsupported Media Type', message: 'Unsupported content type' });
  };
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * JSON.parse reviver: any "__proto__" / "constructor" / "prototype" key anywhere in a body
 * makes the request fail with 400 (prototype pollution).
 */
export function rejectPrototypeKeys(key: string, value: unknown) {
  if (FORBIDDEN_KEYS.has(key)) {
    throw Object.assign(new SyntaxError('Forbidden key in JSON body'), { status: 400 });
  }
  return value;
}
