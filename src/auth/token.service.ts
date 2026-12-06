import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { Env } from '../config/env.js';

const ACCESS_TOKEN_TYPE = 'at+jwt';
const ALGORITHM = 'HS256';
const MAX_TOKEN_LENGTH = 2048;

const accessClaimsSchema = z.object({
  sub: z.uuid(),
  sid: z.uuid(),
  jti: z.uuid(),
  iat: z.number().int(),
  exp: z.number().int(),
});

export type AccessClaims = z.infer<typeof accessClaimsSchema>;

/**
 * Which API a token is for. Each kind has its own audience, so an app token is rejected by the
 * admin API and a dashboard token is rejected by the app API (no cross-JWT confusion).
 */
export type TokenKind = 'app' | 'admin' | 'shop';

/**
 * Access tokens: short-lived HS256 JWTs.
 *  - The algorithm is pinned server-side (no "none", no RS/HS confusion, header `alg` is never trusted).
 *  - The key is a fixed secret: `kid`, `jku`, `jwk`, `x5u` headers are ignored, so no key injection.
 *  - `typ`, `iss`, `aud`, `exp`, `iat` and the claim shapes are all verified.
 *  - Roles are NOT put in the token: they are read from the database on each request,
 *    so claim/role tampering is pointless and role changes apply immediately.
 *
 * Refresh tokens: opaque 256-bit random strings, stored only as SHA-256 hashes, rotated on every use.
 */
@Injectable()
export class TokenService {
  private readonly key: Uint8Array;
  private readonly issuer: string;
  private readonly audiences: Record<TokenKind, string>;
  readonly accessTtlSeconds: number;
  readonly refreshTtlMs: number;

  constructor(config: ConfigService<Env, true>) {
    this.key = new TextEncoder().encode(config.get('JWT_ACCESS_SECRET', { infer: true }));
    this.issuer = config.get('JWT_ISSUER', { infer: true });
    const audience = config.get('JWT_AUDIENCE', { infer: true });
    // "shop" = acting for a shop (owner or employee): its own audience, so a customer (app) token
    // can never call shop routes and a shop token can never call customer routes.
    this.audiences = { app: audience, admin: `${audience}:admin`, shop: `${audience}:shop` };
    this.accessTtlSeconds = config.get('ACCESS_TOKEN_TTL_SECONDS', { infer: true });
    this.refreshTtlMs = config.get('REFRESH_TOKEN_TTL_DAYS', { infer: true }) * 24 * 60 * 60 * 1000;
  }

  /**
   * Shop token for a shop session (sid = ShopSession id). It lives as long as that session, which is
   * checked in the DB on every request, so revoking the session (or its device session) kills it at once.
   */
  async signShopToken(userId: string, shopSessionId: string, expiresAt: Date): Promise<string> {
    return new SignJWT({ sid: shopSessionId })
      .setProtectedHeader({ alg: ALGORITHM, typ: ACCESS_TOKEN_TYPE })
      .setSubject(userId)
      .setIssuer(this.issuer)
      .setAudience(this.audiences.shop)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
      .sign(this.key);
  }

  async signAccessToken(userId: string, sessionId: string, kind: Exclude<TokenKind, 'shop'> = 'app'): Promise<string> {
    return new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: ALGORITHM, typ: ACCESS_TOKEN_TYPE })
      .setSubject(userId)
      .setIssuer(this.issuer)
      .setAudience(this.audiences[kind])
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${this.accessTtlSeconds}s`)
      .sign(this.key);
  }

  /** Returns the verified claims, or null for any invalid/expired/forged token. */
  async verifyAccessToken(token: string, kind: TokenKind = 'app'): Promise<AccessClaims | null> {
    if (token.length > MAX_TOKEN_LENGTH || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
    try {
      const { payload } = await jwtVerify(token, this.key, {
        algorithms: [ALGORITHM],
        typ: ACCESS_TOKEN_TYPE,
        issuer: this.issuer,
        audience: this.audiences[kind],
        requiredClaims: ['sub', 'sid', 'jti', 'iat', 'exp'],
        clockTolerance: 5,
        // Shop tokens may live up to their device session (bounded by the refresh lifetime).
        maxTokenAge: (kind === 'shop' ? Math.ceil(this.refreshTtlMs / 1000) : this.accessTtlSeconds) + 5,
      });
      const claims = accessClaimsSchema.safeParse(payload);
      return claims.success ? claims.data : null;
    } catch (error) {
      if (error instanceof joseErrors.JOSEError) return null;
      throw error;
    }
  }

  /** New opaque refresh token and the hash to store. */
  createRefreshToken(): { token: string; hash: string } {
    const token = `rt_${randomBytes(32).toString('base64url')}`;
    return { token, hash: sha256(token) };
  }

  /** New opaque single-use action token (e.g. password reset) and the hash to store. */
  createActionToken(): { token: string; hash: string } {
    const token = `at_${randomBytes(32).toString('base64url')}`;
    return { token, hash: sha256(token) };
  }
}

export function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
