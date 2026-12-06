import { createParamDecorator, ExecutionContext, SetMetadata, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

/** Dashboard sections. A staff role grants a subset of these (the built-in super role has all). */
export const ADMIN_PERMISSIONS = [
  'overview',
  'shops',
  'customers',
  'invoices',
  'payouts',
  'categories',
  'reviews',
  'notifications',
  'staff',
  'settings',
  'banners',
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

export const ADMIN_ACCESS_KEY = 'adminAccess';

/**
 * Marks a route as a dashboard (staff) route. It then accepts ONLY staff tokens, never app tokens.
 * With a permission, the staff role must include it; with a list, any one of them is enough;
 * without one, any active staff member may call it.
 */
export const AdminAccess = (permission?: AdminPermission | AdminPermission[]) => SetMetadata(ADMIN_ACCESS_KEY, permission ?? '*');

export type AuthStaff = {
  id: string;
  name: string;
  roleId: string;
  permissions: AdminPermission[];
  sessionId: string;
};

export type StaffRequest = Request & { staff?: AuthStaff; requestId?: string };

export const CurrentStaff = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthStaff => {
  const staff = ctx.switchToHttp().getRequest<StaffRequest>().staff;
  if (!staff) throw new UnauthorizedException();
  return staff;
});
