import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Role } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { IS_PUBLIC_KEY, ROLES_KEY, type AuthedRequest } from '../common/auth/decorators.js';
import type { AuthUser } from '../common/auth/auth-user.js';
import {
  ADMIN_ACCESS_KEY,
  ADMIN_PERMISSIONS,
  type AdminPermission,
  type AuthStaff,
  type StaffRequest,
} from '../common/auth/admin.js';
import { TokenService } from './token.service.js';
import {
  isShopPermission,
  SHOP_ACCESS_KEY,
  SHOP_PERMISSIONS,
  type ShopAccessRule,
  type ShopActor,
  type ShopRequest,
} from '../common/auth/shop.js';

const LAST_ACTIVE_RESOLUTION_MS = 5 * 60 * 1000;

/** Employees never pass an owner-only rule; a permission must be held explicitly. */
function allows(actor: ShopActor, rule: ShopAccessRule) {
  if (actor.memberId === null) return true;
  if (rule === 'owner') return false;
  if (rule === 'member') return true;
  return actor.permissions.includes(rule);
}

const bearer = (header: unknown) => {
  if (typeof header !== 'string') return null;
  return /^Bearer ([\w.-]{1,2048})$/.exec(header)?.[1] ?? null;
};

/**
 * Global guard (deny by default):
 *  1. Verifies the Bearer access token (header only — tokens in URLs are never accepted).
 *  2. Loads the session + account from the DB: revoked sessions, logged-out devices,
 *     suspended accounts and changed passwords are rejected immediately (real revocation).
 *  3. App routes enforce `@Roles()`; dashboard routes (`@AdminAccess()`) accept ONLY staff tokens
 *     (separate JWT audience) and enforce the staff role's permissions — all read from the DB.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return false;
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) ?? false;
    const adminAccess = this.reflector.getAllAndOverride<AdminPermission | AdminPermission[] | '*' | undefined>(ADMIN_ACCESS_KEY, targets);

    if (adminAccess !== undefined) {
      if (isPublic) return true; // e.g. staff login / refresh
      const request = context.switchToHttp().getRequest<StaffRequest>();
      const staff = await this.authenticateStaff(request);
      if (!staff) throw new UnauthorizedException();
      // A list means "any one of these sections" (e.g. a customer profile opened from payouts or invoices).
      const required = adminAccess === '*' ? null : Array.isArray(adminAccess) ? adminAccess : [adminAccess];
      if (required && !required.some((p) => staff.permissions.includes(p))) throw new ForbiddenException();
      request.staff = staff;
      return true;
    }

    const request = context.switchToHttp().getRequest<ShopRequest>();

    // Shop routes accept ONLY shop tokens (own audience, own session); app tokens are refused here,
    // and shop tokens are refused everywhere else (authenticate() verifies the app audience only).
    const shopRule = this.reflector.getAllAndOverride<ShopAccessRule | undefined>(SHOP_ACCESS_KEY, targets);
    if (shopRule) {
      const actor = await this.authenticateShop(request);
      if (!actor) throw new UnauthorizedException();
      if (!allows(actor, shopRule)) throw new ForbiddenException();
      request.shopActor = actor;
      return true;
    }

    const roles = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    const user = await this.authenticate(request);
    if (user) request.user = user;

    if (isPublic) return true;
    if (!user) throw new UnauthorizedException();
    if (roles?.length && !roles.includes(user.role)) throw new ForbiddenException();
    return true;
  }

  /**
   * A shop token → its shop session → who is acting, all re-read from the DB on every request:
   *  - the shop session and its device session must be live (logout / password change / revoke end both);
   *  - the account must be active and verified;
   *  - OWNER: still owns the shop (or is a business account that hasn't registered one and has no job);
   *  - EMPLOYEE: that same job is still ACTIVE, belongs to this account, in an APPROVED shop whose owner
   *    account is active, and the account owns no shop. Permissions come from the job row, so changes apply at once.
   */
  private async authenticateShop(request: ShopRequest): Promise<ShopActor | null> {
    const token = bearer(request.headers.authorization);
    if (!token) return null;
    const claims = await this.tokens.verifyAccessToken(token, 'shop');
    if (!claims) return null;

    const session = await this.prisma.shopSession.findUnique({
      where: { id: claims.sid },
      select: {
        kind: true,
        userId: true,
        memberId: true,
        revokedAt: true,
        expiresAt: true,
        appSessionId: true,
        appSession: { select: { userId: true, revokedAt: true, expiresAt: true } },
        user: {
          select: {
            name: true,
            role: true,
            status: true,
            phoneVerifiedAt: true,
            shop: { select: { id: true } },
            shopMemberships: { where: { status: { in: ['ACTIVE', 'SUSPENDED'] } }, select: { id: true } },
          },
        },
        member: { select: { status: true, userId: true, permissions: true, shop: { select: { id: true, ownerId: true, status: true, owner: { select: { status: true } } } } } },
      },
    });
    const now = new Date();
    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt <= now ||
      session.appSession.userId !== claims.sub ||
      session.appSession.revokedAt ||
      session.appSession.expiresAt <= now ||
      session.user.status !== 'ACTIVE' ||
      !session.user.phoneVerifiedAt
    ) {
      return null;
    }

    const { user } = session;
    const base = { userId: claims.sub, name: user.name, shopSessionId: claims.sid };
    // Request-scoped identity for code that needs the account (same device session).
    request.user = { id: claims.sub, role: user.role, sessionId: session.appSessionId };

    if (session.kind === 'OWNER') {
      if (session.memberId !== null) return null;
      if (user.shop) return { ...base, shopId: user.shop.id, ownerId: claims.sub, memberId: null, permissions: [...SHOP_PERMISSIONS] };
      if (user.role === 'TRADER' && user.shopMemberships.length === 0) {
        return { ...base, shopId: null, ownerId: claims.sub, memberId: null, permissions: [...SHOP_PERMISSIONS] };
      }
      return null;
    }

    const { member } = session;
    if (
      !member ||
      user.shop ||
      member.userId !== claims.sub ||
      member.status !== 'ACTIVE' ||
      member.shop.status !== 'APPROVED' ||
      member.shop.owner.status !== 'ACTIVE' ||
      member.shop.ownerId === claims.sub
    ) {
      return null;
    }
    return {
      ...base,
      shopId: member.shop.id,
      ownerId: member.shop.ownerId,
      memberId: session.memberId,
      permissions: member.permissions.filter(isShopPermission),
    };
  }

  private async authenticate(request: AuthedRequest): Promise<AuthUser | null> {
    const token = bearer(request.headers.authorization);
    if (!token) return null;

    const claims = await this.tokens.verifyAccessToken(token, 'app');
    if (!claims) return null;

    const session = await this.prisma.session.findUnique({
      where: { id: claims.sid },
      select: {
        userId: true,
        revokedAt: true,
        expiresAt: true,
        user: { select: { role: true, status: true, phoneVerifiedAt: true } },
      },
    });
    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      session.user.status !== 'ACTIVE' ||
      !session.user.phoneVerifiedAt
    ) {
      return null;
    }
    return { id: claims.sub, role: session.user.role, sessionId: claims.sid };
  }

  private async authenticateStaff(request: StaffRequest): Promise<AuthStaff | null> {
    const token = bearer(request.headers.authorization);
    if (!token) return null;

    const claims = await this.tokens.verifyAccessToken(token, 'admin');
    if (!claims) return null;

    const session = await this.prisma.staffSession.findUnique({
      where: { id: claims.sid },
      select: {
        staffId: true,
        revokedAt: true,
        expiresAt: true,
        staff: {
          select: { name: true, status: true, roleId: true, lastActiveAt: true, role: { select: { permissions: true, locked: true } } },
        },
      },
    });
    const now = new Date();
    if (!session || session.staffId !== claims.sub || session.revokedAt || session.expiresAt <= now || session.staff.status !== 'ACTIVE') {
      return null;
    }

    const { staff } = session;
    if (!staff.lastActiveAt || now.getTime() - staff.lastActiveAt.getTime() > LAST_ACTIVE_RESOLUTION_MS) {
      await this.prisma.staff.update({ where: { id: claims.sub }, data: { lastActiveAt: now } }).catch(() => undefined);
    }

    // The locked (super) role always has every permission; others only known keys from the DB.
    const permissions = staff.role.locked
      ? [...ADMIN_PERMISSIONS]
      : staff.role.permissions.filter((p): p is AdminPermission => (ADMIN_PERMISSIONS as readonly string[]).includes(p));
    return { id: claims.sub, name: staff.name, roleId: staff.roleId, permissions, sessionId: claims.sid };
  }
}
