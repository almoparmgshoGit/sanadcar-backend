import { z } from 'zod';
import { paginationSchema, phoneSchema, safeText } from '../common/validation.js';
import { SHOP_PERMISSIONS } from '../common/auth/shop.js';

const roleSchema = z.enum(['SUPERVISOR', 'CASHIER', 'TECHNICIAN', 'CUSTOM']);
/** Duplicates are dropped; unknown keys are rejected. */
const permissionsSchema = z
  .array(z.enum(SHOP_PERMISSIONS))
  .max(SHOP_PERMISSIONS.length)
  .transform((list) => [...new Set(list)]);
const jobTitleSchema = z.union([safeText(2, 60), z.literal('')]);

export const inviteMemberSchema = z.strictObject({
  phone: phoneSchema,
  name: safeText(2, 60),
  jobTitle: jobTitleSchema.default(''),
  role: roleSchema,
  permissions: permissionsSchema,
});
export type InviteMemberDto = z.infer<typeof inviteMemberSchema>;

export const updateMemberSchema = z
  .strictObject({
    name: safeText(2, 60).optional(),
    jobTitle: jobTitleSchema.optional(),
    role: roleSchema.optional(),
    permissions: permissionsSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'nothing to update');
export type UpdateMemberDto = z.infer<typeof updateMemberSchema>;

export const activityQuerySchema = z.strictObject({
  ...paginationSchema,
  memberId: z.uuid().optional(),
});
export type ActivityQuery = z.infer<typeof activityQuerySchema>;
