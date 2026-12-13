import { z } from 'zod';
import { paginationSchema, phoneSchema, safeMultilineText, safeText } from '../common/validation.js';

const booleanQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
const minutesOfDay = z.number().int().min(0).max(1439);

/** Seeded slugs ("maintenance") and random dashboard ids ("c_9f…"). */
export const categoryIdSchema = z.string().max(32).regex(/^[a-z][a-z0-9_-]{1,31}$/);

export const listShopsSchema = z
  .strictObject({
    categoryId: categoryIdSchema.optional(),
    q: safeText(1, 60).optional(),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    radiusKm: z.coerce.number().min(1).max(50).default(20),
    sort: z.enum(['distance', 'rating', 'reviews']).optional(),
    openNow: booleanQuery.optional(),
    verified: booleanQuery.optional(),
    /** Minimum average rating (e.g. 4 → "4 stars and up"). */
    minRating: z.coerce.number().min(1).max(5).optional(),
    ...paginationSchema,
  })
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), { message: 'lat and lng go together', path: ['lng'] })
  .refine((v) => v.sort !== 'distance' || v.lat !== undefined, { message: 'distance sort needs lat/lng', path: ['sort'] });
export type ListShopsQuery = z.infer<typeof listShopsSchema>;

export const reviewsQuerySchema = z.strictObject(paginationSchema);

export const serviceSchema = z.strictObject({
  name: safeText(2, 80),
  /** Halalas. 0 = no price listed (traders may list just the services they offer). */
  price: z.number().int().min(0).max(100_000_000).default(0),
  priceFrom: z.boolean().default(false),
  duration: safeText(1, 30).optional(),
});

/** Shop fields shared by the trader form and the staff editor (same rules on both sides). */
export const shopFields = {
  name: safeText(2, 80),
  categoryId: categoryIdSchema,
  crNumber: z.string().max(10).regex(/^\d{10}$/, 'must be 10 digits'),
  phone: phoneSchema,
  about: safeMultilineText(500),
  // Saudi Arabia bounding box (business rule: shops must be located in KSA).
  latitude: z.number().min(16).max(33),
  longitude: z.number().min(34).max(56),
  address: safeText(3, 200),
  days: z
    .array(z.enum(['SAT', 'SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI']))
    .min(1)
    .max(7)
    .refine((d) => new Set(d).size === d.length, 'duplicate days'),
  opensAt: minutesOfDay,
  closesAt: minutesOfDay,
  services: z.array(serviceSchema).max(30),
};

/**
 * What a trader can set on their shop. `status`, `verified`, `ownerId`, ratings, etc. are not
 * in the schema, so they are rejected (strict) — no mass assignment / self-approval.
 */
export const upsertShopSchema = z
  .strictObject({ ...shopFields, about: shopFields.about.default(''), services: shopFields.services.default([]) })
  .refine((v) => v.opensAt !== v.closesAt, { message: 'opening and closing times must differ', path: ['closesAt'] });
export type UpsertShopDto = z.infer<typeof upsertShopSchema>;

/** Saudi VAT number: 15 digits, starting and ending with 3. null removes it. */
export const shopVatSchema = z.strictObject({
  vatNumber: z.union([z.string().regex(/^3\d{13}3$/), z.null()]),
});
export type ShopVatDto = z.infer<typeof shopVatSchema>;

export const shopVisibilitySchema = z.strictObject({ visible: z.boolean() });
export type ShopVisibilityDto = z.infer<typeof shopVisibilitySchema>;

export const adminListShopsSchema = z.strictObject({
  status: z.enum(['DRAFT', 'PENDING', 'CHANGES_REQUESTED', 'APPROVED', 'REJECTED', 'SUSPENDED']).optional(),
  ...paginationSchema,
});
export type AdminListShopsQuery = z.infer<typeof adminListShopsSchema>;

export const reviewDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('approve'), note: safeMultilineText(500).optional() }),
  z.strictObject({ decision: z.literal('request_changes'), note: safeMultilineText(500).pipe(z.string().min(3)) }),
  z.strictObject({ decision: z.literal('reject'), note: safeMultilineText(500).pipe(z.string().min(3)) }),
]);
export type ReviewDecisionDto = z.infer<typeof reviewDecisionSchema>;

export const setVerifiedSchema = z.strictObject({ verified: z.boolean() });
export const setSuspendedSchema = z.strictObject({ suspended: z.boolean(), note: safeMultilineText(500).optional() });
