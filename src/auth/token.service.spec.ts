import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TokenService } from './token.service.js';

const SECRET = 'x'.repeat(64);
const config = {
  get: (key: string) =>
    ({
      JWT_ACCESS_SECRET: SECRET,
      JWT_ISSUER: 'iss',
      JWT_AUDIENCE: 'aud',
      ACCESS_TOKEN_TTL_SECONDS: 900,
      REFRESH_TOKEN_TTL_DAYS: 30,
    })[key],
};

describe('TokenService', () => {
  const tokens = new TokenService(config as never);
  const userId = randomUUID();
  const sessionId = randomUUID();
  const key = new TextEncoder().encode(SECRET);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');

  it('round-trips a valid access token', async () => {
    const claims = await tokens.verifyAccessToken(await tokens.signAccessToken(userId, sessionId));
    expect(claims?.sub).toBe(userId);
    expect(claims?.sid).toBe(sessionId);
  });

  it('rejects alg=none', async () => {
    const [, payload] = (await tokens.signAccessToken(userId, sessionId)).split('.');
    expect(await tokens.verifyAccessToken(`${b64({ alg: 'none', typ: 'at+jwt' })}.${payload}.`)).toBeNull();
  });

  it('rejects a tampered payload', async () => {
    const [header, payload, sig] = (await tokens.signAccessToken(userId, sessionId)).split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as object;
    expect(await tokens.verifyAccessToken(`${header}.${b64({ ...claims, sub: randomUUID() })}.${sig}`)).toBeNull();
  });

  it('rejects wrong typ, issuer, audience and expired tokens', async () => {
    const base = () => new SignJWT({ sid: sessionId }).setSubject(userId).setJti(randomUUID()).setIssuedAt();
    const wrongTyp = await base().setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setIssuer('iss').setAudience('aud').setExpirationTime('5m').sign(key);
    const wrongIss = await base().setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' }).setIssuer('evil').setAudience('aud').setExpirationTime('5m').sign(key);
    const wrongAud = await base().setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' }).setIssuer('iss').setAudience('other').setExpirationTime('5m').sign(key);
    const expired = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setSubject(userId)
      .setJti(randomUUID())
      .setIssuer('iss')
      .setAudience('aud')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 2000)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1000)
      .sign(key);
    for (const t of [wrongTyp, wrongIss, wrongAud, expired]) expect(await tokens.verifyAccessToken(t)).toBeNull();
  });

  it('rejects tokens signed with another key', async () => {
    const forged = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setSubject(userId)
      .setJti(randomUUID())
      .setIssuer('iss')
      .setAudience('aud')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('y'.repeat(64)));
    expect(await tokens.verifyAccessToken(forged)).toBeNull();
  });

  it('creates unique opaque refresh tokens with a stored hash', () => {
    const a = tokens.createRefreshToken();
    const b = tokens.createRefreshToken();
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).not.toContain(a.token);
  });

  it('keeps app, shop and admin tokens apart (each is refused by the other APIs)', async () => {
    const app = await tokens.signAccessToken(userId, sessionId);
    const admin = await tokens.signAccessToken(userId, sessionId, 'admin');
    const shop = await tokens.signShopToken(userId, sessionId, new Date(Date.now() + 60 * 60 * 1000));
    expect(await tokens.verifyAccessToken(shop, 'shop')).not.toBeNull();
    expect(await tokens.verifyAccessToken(shop, 'app')).toBeNull();
    expect(await tokens.verifyAccessToken(shop, 'admin')).toBeNull();
    expect(await tokens.verifyAccessToken(app, 'shop')).toBeNull();
    expect(await tokens.verifyAccessToken(admin, 'shop')).toBeNull();
  });

  it('rejects an expired shop token', async () => {
    const shop = await tokens.signShopToken(userId, sessionId, new Date(Date.now() - 60 * 1000));
    expect(await tokens.verifyAccessToken(shop, 'shop')).toBeNull();
  });
});
