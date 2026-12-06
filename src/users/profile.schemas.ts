import { z } from 'zod';
import { isValidRegion } from '../common/saudi-regions.js';
import { normalizeDigits, safeText } from '../common/validation.js';

/**
 * Optional contact email. "" or null clears it. Lower-cased; not a login identity and never
 * used for password reset (the phone + OTP stays the only recovery channel).
 */
const emailSchema = z
  .string()
  .max(254)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.union([z.literal(''), z.email().max(254)]))
  .transform((s) => (s === '' ? null : s));

/**
 * Only these fields are editable. `role`, `phone`, `status`, `avatarFile`, etc. are rejected by the
 * strict schema (mass assignment / privilege escalation through profile updates is impossible).
 */
export const updateProfileSchema = z
  .strictObject({
    name: safeText(2, 60).optional(),
    region: z.string().max(40).optional(),
    governorate: z.string().max(40).optional(),
    notificationsEnabled: z.boolean().optional(),
    notifyPayments: z.boolean().optional(),
    notifyReviews: z.boolean().optional(),
    email: z.union([emailSchema, z.null()]).optional(),
  })
  .refine((v) => (v.region === undefined) === (v.governorate === undefined), {
    message: 'region and governorate must be sent together',
    path: ['governorate'],
  })
  .refine((v) => v.region === undefined || isValidRegion(v.region, v.governorate!), {
    message: 'invalid region/governorate',
    path: ['governorate'],
  });
export type UpdateProfileDto = z.infer<typeof updateProfileSchema>;

// ───────────── Vehicles ─────────────

export const MAX_VEHICLES = 10;
export const MIN_VEHICLE_YEAR = 1960;
const maxVehicleYear = () => new Date().getUTCFullYear() + 1;

const ARABIC_LETTERS = /^[ء-ي]{1,3}$/;
const LATIN_LETTERS = /^[A-Z]{1,3}$/;

/**
 * Saudi plate: 1–3 letters (all Arabic or all Latin) and 1–4 digits, in either order, with optional
 * spaces/dashes. Stored as "<letters> <digits>". "" clears it.
 */
export const plateSchema = z
  .string()
  .max(40)
  .transform((s) => normalizeDigits(s).toUpperCase().replace(/[\s\-_.]/g, ''))
  .pipe(z.string().max(12))
  .transform((s, ctx) => {
    if (s === '') return '';
    const letters = s.replace(/\d/g, '');
    const digits = s.replace(/\D/g, '');
    const ordered = s === letters + digits || s === digits + letters;
    if (!ordered || !/^\d{1,4}$/.test(digits) || !(ARABIC_LETTERS.test(letters) || LATIN_LETTERS.test(letters))) {
      ctx.addIssue({ code: 'custom', message: 'must be 1-3 letters and 1-4 digits' });
      return z.NEVER;
    }
    return `${letters} ${digits}`;
  });

const yearSchema = z.coerce
  .number()
  .int()
  .refine((y) => y >= MIN_VEHICLE_YEAR && y <= maxVehicleYear(), 'is not a valid model year');

const vehicleFields = {
  make: safeText(2, 40),
  model: safeText(1, 40),
  year: yearSchema,
  plate: plateSchema.optional(),
  color: z.union([z.literal(''), safeText(2, 30)]).optional(),
  nickname: z.union([z.literal(''), safeText(2, 40)]).optional(),
  isDefault: z.boolean().optional(),
};

export const createVehicleSchema = z.strictObject(vehicleFields);
export type CreateVehicleDto = z.infer<typeof createVehicleSchema>;

export const updateVehicleSchema = z
  .strictObject({
    make: vehicleFields.make.optional(),
    model: vehicleFields.model.optional(),
    year: yearSchema.optional(),
    plate: vehicleFields.plate,
    color: vehicleFields.color,
    nickname: vehicleFields.nickname,
    isDefault: vehicleFields.isDefault,
  })
  .refine((v) => Object.keys(v).length > 0, 'nothing to update');
export type UpdateVehicleDto = z.infer<typeof updateVehicleSchema>;
