import {
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  SetMetadata,
} from '@nestjs/common';
import type { ShopMemberRole } from '../../generated/prisma/client.js';
import type { AuthedRequest } from './decorators.js';

/**
 * What a shop employee may do. The owner always has every permission, plus the owner-only
 * actions (shop settings, bank account, employees) that can never be delegated.
 */
export const SHOP_PERMISSIONS = [
  'invoices.view',
  'invoices.create',
  /** Mark paid in cash, send payment reminders. */
  'invoices.collect',
  'invoices.cancel',
  /** Offers (display only). */
  'catalog.manage',
  'reviews.view',
  'reviews.reply',
  /** Revenue, payouts, money totals on the dashboard. */
  'finance.view',
] as const;
export type ShopPermission = (typeof SHOP_PERMISSIONS)[number];

/** Default permissions per preset role (the owner can then add or remove any of them). */
export const SHOP_ROLE_PRESETS: Record<
  ShopMemberRole,
  readonly ShopPermission[]
> = {
  SUPERVISOR: SHOP_PERMISSIONS,
  CASHIER: ['invoices.view', 'invoices.create', 'invoices.collect'],
  TECHNICIAN: ['invoices.view'],
  CUSTOM: [],
};

export const isShopPermission = (p: string): p is ShopPermission =>
  (SHOP_PERMISSIONS as readonly string[]).includes(p);

export const SHOP_ACCESS_KEY = 'shopAccess';

/**
 * Who may call a shop route:
 *  - a permission → the owner, or an active employee holding it;
 *  - 'member'     → the owner or any active employee (read-only basics: shop header, badges, photos);
 *  - 'owner'      → the owner only (shop settings, bank account, employees, registration).
 * The shop always comes from the caller's account, never from the URL.
 */
export type ShopAccessRule = ShopPermission | 'member' | 'owner';
export const ShopAccess = (rule: ShopAccessRule) =>
  SetMetadata(SHOP_ACCESS_KEY, rule);

/** The caller acting for a shop. `ownerId` is what the shop services are keyed by. */
export type ShopActor = {
  userId: string;
  /** The shop session (shop token) this request came with. */
  shopSessionId: string;
  name: string;
  /** Null for an owner who hasn't registered a shop yet. */
  shopId: string | null;
  ownerId: string;
  /** Null = the owner. */
  memberId: string | null;
  permissions: ShopPermission[];
};

export type ShopRequest = AuthedRequest & {
  shopActor?: ShopActor;
  /** Set by a handler whose request changed nothing (e.g. an idempotent replay): no activity entry. */
  skipShopActivity?: boolean;
};

export const CurrentShop = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): ShopActor => {
    const actor = ctx.switchToHttp().getRequest<ShopRequest>().shopActor;
    if (!actor) throw new ForbiddenException();
    return actor;
  },
);

/** Marks a successful shop write for the "who did what" log (see ShopActivityInterceptor). */
export const SHOP_ACTIVITY_KEY = 'shopActivity';
export const ShopActivity = (action: string) =>
  SetMetadata(SHOP_ACTIVITY_KEY, action);
