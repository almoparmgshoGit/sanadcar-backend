import { z } from 'zod';
import { halalasSchema, safeMultilineText, safeText } from '../common/validation.js';

/** Business limits shared by the services (kept here so the mobile app can mirror them). */
export const MAX_ACTIVE_OFFERS_PER_SHOP = 20;
export const MAX_OFFER_DAYS = 90;

// ───────────── Offers (display only: no booking or buying in the app) ─────────────

/** "YYYY-MM-DD" (Saudi day); the offer runs until the end of that day. */
const offerEndDay = z.iso.date();

export const offerSchema = z.strictObject({
  title: safeText(2, 80),
  discountPercent: z.number().int().min(1).max(90),
  /** Price after the discount, halalas. */
  price: halalasSchema,
  endsOn: offerEndDay,
  /** "اعرضه ضمن العروض الترويجية": only a request; staff decide whether and where. */
  requestPromotion: z.boolean().default(false),
});
export type OfferDto = z.infer<typeof offerSchema>;
export const offerUpdateSchema = offerSchema.partial().extend({ active: z.boolean().optional() });
export type OfferUpdateDto = z.infer<typeof offerUpdateSchema>;

export const featuredOffersSchema = z.strictObject({ placement: z.enum(['HOME_BANNER', 'HOME_OFFERS']) });

export const adminOfferDecisionSchema = z.discriminatedUnion('decision', [
  z.strictObject({ decision: z.literal('approve'), placement: z.enum(['HOME_BANNER', 'HOME_OFFERS']) }),
  z.strictObject({ decision: z.literal('reject'), note: safeMultilineText(300).pipe(z.string().min(3)) }),
  /** Takes an approved offer out of the promoted spots. */
  z.strictObject({ decision: z.literal('stop'), note: safeMultilineText(300).default('') }),
]);
export type AdminOfferDecision = z.infer<typeof adminOfferDecisionSchema>;
