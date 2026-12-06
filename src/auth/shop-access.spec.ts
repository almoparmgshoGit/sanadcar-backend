import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SHOP_ACCESS_KEY, SHOP_PERMISSIONS, type ShopAccessRule, type ShopRequest } from '../common/auth/shop.js';
import { AuthGuard } from './auth.guard.js';
import type { TokenKind } from './token.service.js';

const USER = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const SHOP = '33333333-3333-4333-8333-333333333333';
const MEMBER = '44444444-4444-4444-8444-444444444444';
const SHOP_SID = '55555555-5555-4555-8555-555555555555';
const APP_SID = '66666666-6666-4666-8666-666666666666';

const later = () => new Date(Date.now() + 60_000);

type SessionRow = {
  kind: 'OWNER' | 'EMPLOYEE';
  memberId: string | null;
  revokedAt?: Date | null;
  appRevokedAt?: Date | null;
  user?: Partial<{ role: 'CUSTOMER' | 'TRADER'; status: string; shop: { id: string } | null; jobs: number }>;
  member?: { status: string; userId: string; permissions: string[]; ownerId?: string; shopStatus?: string; ownerStatus?: string } | null;
};

/**
 * Guard where the bearer token verifies only as `tokenKind` (a real JWT has exactly one audience),
 * and the shop session row is `row`. The route requires `rule` (or is a customer route when null).
 */
function setup(rule: ShopAccessRule | null, tokenKind: TokenKind, row: SessionRow | null) {
  const reflector = {
    getAllAndOverride: (key: string) => (key === SHOP_ACCESS_KEY ? (rule ?? undefined) : undefined),
  } as unknown as Reflector;
  const tokens = {
    verifyAccessToken: async (_token: string, kind: TokenKind) =>
      kind === tokenKind ? { sub: USER, sid: tokenKind === 'shop' ? SHOP_SID : APP_SID } : null,
  };
  const user = { role: 'CUSTOMER' as const, status: 'ACTIVE', shop: null, jobs: 0, ...row?.user };
  const prisma = {
    session: {
      findUnique: async () => ({
        userId: USER,
        revokedAt: null,
        expiresAt: later(),
        user: { role: user.role, status: 'ACTIVE', phoneVerifiedAt: new Date() },
      }),
    },
    shopSession: {
      findUnique: async () =>
        row && {
          kind: row.kind,
          userId: USER,
          memberId: row.memberId,
          revokedAt: row.revokedAt ?? null,
          expiresAt: later(),
          appSessionId: APP_SID,
          appSession: { userId: USER, revokedAt: row.appRevokedAt ?? null, expiresAt: later() },
          user: {
            name: 'Ali',
            role: user.role,
            status: user.status,
            phoneVerifiedAt: new Date(),
            shop: user.shop,
            shopMemberships: Array.from({ length: user.jobs }, () => ({ id: MEMBER })),
          },
          member: row.member
            ? {
                status: row.member.status,
                userId: row.member.userId,
                permissions: row.member.permissions,
                shop: {
                  id: SHOP,
                  ownerId: row.member.ownerId ?? OWNER,
                  status: row.member.shopStatus ?? 'APPROVED',
                  owner: { status: row.member.ownerStatus ?? 'ACTIVE' },
                },
              }
            : null,
        },
    },
  };
  const guard = new AuthGuard(reflector, tokens as never, prisma as never);
  const request = { headers: { authorization: 'Bearer a.b.c' }, params: {} } as unknown as ShopRequest;
  const context = {
    getType: () => 'http',
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  return { run: () => guard.canActivate(context as never), request };
}

const employee = (permissions: string[], extra: Partial<NonNullable<SessionRow['member']>> = {}): SessionRow => ({
  kind: 'EMPLOYEE',
  memberId: MEMBER,
  user: { jobs: 1 },
  member: { status: 'ACTIVE', userId: USER, permissions, ...extra },
});
const owner: SessionRow = { kind: 'OWNER', memberId: null, user: { role: 'TRADER', shop: { id: SHOP } } };

describe('AuthGuard · shop sessions', () => {
  describe('token separation', () => {
    it('refuses a customer (app) token on shop routes', async () => {
      await expect(setup('member', 'app', owner).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a shop token on customer routes', async () => {
      await expect(setup(null, 'shop', owner).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a revoked shop session', async () => {
      await expect(setup('member', 'shop', { ...owner, revokedAt: new Date() }).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a shop session whose device session was logged out', async () => {
      await expect(setup('member', 'shop', { ...owner, appRevokedAt: new Date() }).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('owner', () => {
    it('gets every permission, keyed by their own id', async () => {
      const { run, request } = setup('owner', 'shop', owner);
      await expect(run()).resolves.toBe(true);
      expect(request.shopActor).toMatchObject({ ownerId: USER, shopId: SHOP, memberId: null, shopSessionId: SHOP_SID });
      expect(request.shopActor?.permissions).toEqual([...SHOP_PERMISSIONS]);
    });

    it('a business account without a shop and without a job is an owner who has not registered yet', async () => {
      const { run, request } = setup('owner', 'shop', { kind: 'OWNER', memberId: null, user: { role: 'TRADER', shop: null } });
      await expect(run()).resolves.toBe(true);
      expect(request.shopActor).toMatchObject({ ownerId: USER, shopId: null });
    });

    it('an OWNER session stops working once the account has a job and no shop', async () => {
      const row: SessionRow = { kind: 'OWNER', memberId: null, user: { role: 'TRADER', shop: null, jobs: 1 } };
      await expect(setup('member', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('a customer account can never hold an owner session for a shop it does not own', async () => {
      const row: SessionRow = { kind: 'OWNER', memberId: null, user: { role: 'CUSTOMER', shop: null } };
      await expect(setup('member', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('employee', () => {
    it('acts with a permission they hold, on behalf of the shop owner', async () => {
      const { run, request } = setup('invoices.create', 'shop', employee(['invoices.create']));
      await expect(run()).resolves.toBe(true);
      expect(request.shopActor).toMatchObject({ ownerId: OWNER, shopId: SHOP, memberId: MEMBER, userId: USER });
    });

    it('is refused without the permission', async () => {
      await expect(setup('invoices.cancel', 'shop', employee(['invoices.create'])).run()).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('never passes owner-only routes, even with every permission', async () => {
      await expect(setup('owner', 'shop', employee([...SHOP_PERMISSIONS])).run()).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('ignores unknown permission keys stored in the database', async () => {
      const row = employee(['finance.view ', 'FINANCE.VIEW', '*', 'owner']);
      await expect(setup('finance.view', 'shop', row).run()).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('is cut off as soon as the job is suspended', async () => {
      const row = employee(['invoices.view'], { status: 'SUSPENDED' });
      await expect(setup('invoices.view', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('cannot use a session bound to someone else\'s job', async () => {
      const row = employee(['invoices.view'], { userId: OWNER });
      await expect(setup('invoices.view', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('is cut off when the shop is no longer approved', async () => {
      const row = employee(['invoices.view'], { shopStatus: 'SUSPENDED' });
      await expect(setup('invoices.view', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('is cut off when the shop owner\'s account is suspended', async () => {
      const row = employee(['invoices.view'], { ownerStatus: 'SUSPENDED' });
      await expect(setup('invoices.view', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('an EMPLOYEE session without a job row is refused (never read as an owner)', async () => {
      const row: SessionRow = { kind: 'EMPLOYEE', memberId: MEMBER, member: null };
      await expect(setup('member', 'shop', row).run()).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });
});
