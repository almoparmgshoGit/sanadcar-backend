import type { Request } from 'express';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/** Strips control characters (CR/LF etc.) and truncates — safe to store and log. */
export function cleanForLog(value: string | null | undefined, max = 200): string {
  return (value ?? '').replace(CONTROL_CHARS, ' ').slice(0, max);
}

/** Client IP (honours the configured `trust proxy` only) and a sanitised User-Agent. */
export function clientMeta(req: Request) {
  const ua = req.headers['user-agent'];
  return {
    ip: cleanForLog(req.ip, 64) || undefined,
    userAgent: typeof ua === 'string' ? cleanForLog(ua, 200) : undefined,
  };
}
