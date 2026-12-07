import { z } from 'zod';

/**
 * Shared input schemas.
 * Rules: every string has a max length (checked before any regex, so no ReDoS),
 * regexes are anchored and linear, and objects are strict (unknown keys → 400, no mass assignment).
 */

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN = '۰۱۲۳۴۵۶۷۸۹';

/** Arabic-Indic / Persian digits → Latin digits (same as the mobile app). */
export function normalizeDigits(value: string) {
  return value.replace(/[٠-٩۰-۹]/g, (d) => {
    const i = ARABIC_INDIC.indexOf(d);
    return String(i >= 0 ? i : PERSIAN.indexOf(d));
  });
}

// C0/C1 control characters (CR/LF included → no CRLF/log/header injection through text fields)
// and angle brackets (no HTML/script markup can ever be stored → no stored XSS / HTML injection).
// Also bidi override characters, which are used to visually spoof text.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F<>\u202A-\u202E\u2066-\u2069]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_MULTILINE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F<>\u202A-\u202E\u2066-\u2069]/;

/** Single-line user text: trimmed, NFC-normalised, no markup or control characters. */
export const safeText = (min: number, max: number) =>
  z
    .string()
    .max(max * 4)
    .transform((s) => s.normalize('NFC').trim())
    .pipe(
      z
        .string()
        .min(min)
        .max(max)
        .refine((s) => !UNSAFE_TEXT.test(s), 'contains characters that are not allowed'),
    );

/** Multi-line user text (reviews, descriptions): like safeText but allows "\n". */
export const safeMultilineText = (max: number) =>
  z
    .string()
    .max(max * 4)
    .transform((s) => s.normalize('NFC').replace(/\r\n?/g, '\n').trim())
    .pipe(
      z
        .string()
        .max(max)
        .refine((s) => !UNSAFE_MULTILINE.test(s), 'contains characters that are not allowed'),
    );

/** Saudi mobile without country code: 9 digits starting with 5. Accepts Arabic digits. */
export const phoneSchema = z
  .string()
  .max(20)
  .transform((s) => normalizeDigits(s).replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^5\d{8}$/, 'must be a Saudi mobile number like 5XXXXXXXX'));

export const otpCodeSchema = z
  .string()
  .max(12)
  .transform((s) => normalizeDigits(s).trim())
  // The length is set in the dashboard to match the SMS provider's template (4 by default).
  .pipe(z.string().regex(/^\d{4,8}$/, 'must be 4 to 8 digits'));

/** Password policy: 8–128 chars, letters and digits, not a common password, not the phone number. */
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', '1234567890', '11111111',
  '00000000', '87654321', 'qwerty123', 'qwertyui', 'abc12345', 'abcd1234', 'iloveyou1',
  'admin123', 'welcome1', 'passw0rd', 'sanadcar1', 'sanad123', 'aa123456', 'a1234567',
]);

export const passwordSchema = z
  .string()
  .min(8, 'must be at least 8 characters')
  .max(128)
  .refine((p) => /[A-Za-z؀-ۿ]/.test(p) && /\d/.test(normalizeDigits(p)), 'must contain letters and digits')
  .refine((p) => !COMMON_PASSWORDS.has(p.toLowerCase()), 'is too common');

export const uuidSchema = z.uuid();

/** Bounded pagination (no pagination abuse: hard cap on page size and depth). */
export const paginationSchema = {
  page: z.coerce.number().int().min(1).max(500).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
};

export const paginate = (page: number, limit: number) => ({ skip: (page - 1) * limit, take: limit });

/** Halalas: positive integer, max 1,000,000 SAR. */
export const halalasSchema = z.number().int().positive().max(100_000_000);
