import { z } from 'zod';
import { halalasSchema, paginationSchema, phoneSchema, safeText } from '../common/validation.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Must match CAR_COLORS in the mobile app (src/constants/carColors.ts). */
export const CAR_COLORS = ['أبيض', 'أسود', 'فضي', 'رمادي', 'أحمر', 'أزرق', 'بيج', 'ذهبي', 'أخضر', 'بني', 'أخرى'] as const;

/**
 * Only descriptive data and unit prices come from the trader. Subtotal, VAT, total and status
 * are always computed by the server (no price/total/status manipulation). Quantities must be
 * positive integers (no negative-quantity tricks).
 */
export const createInvoiceSchema = z.strictObject({
  customerPhone: phoneSchema,
  /**
   * The shop accepts invoicing a number with no Sanad Car account (a guest invoice: paid in cash or through
   * a payment link). Without it such a number is refused (404), as older app versions expect.
   */
  allowGuest: z.boolean().optional(),
  /** Guest invoices only: the customer's name as the shop knows it (shown on the payment page). */
  customerName: safeText(2, 60).optional(),
  car: safeText(2, 80),
  carColor: z.enum(CAR_COLORS).optional(),
  dueDate: z.iso
    .date()
    .transform((d) => new Date(`${d}T23:59:59+03:00`))
    .refine((d) => d.getTime() >= Date.now() && d.getTime() <= Date.now() + 90 * DAY_MS, 'must be within the next 90 days'),
  items: z
    .array(
      z.strictObject({
        name: safeText(2, 80),
        unitPrice: halalasSchema,
        quantity: z.number().int().min(1).max(100).default(1),
      }),
    )
    .min(1)
    .max(30),
});
export type CreateInvoiceDto = z.infer<typeof createInvoiceSchema>;

export const customerLookupSchema = z.strictObject({ phone: phoneSchema });
export type CustomerLookupQuery = z.infer<typeof customerLookupSchema>;

export const listInvoicesSchema = z.strictObject({
  status: z.enum(['due', 'paid', 'cancelled', 'all']).default('all'),
  ...paginationSchema,
});
export type ListInvoicesQuery = z.infer<typeof listInvoicesSchema>;
