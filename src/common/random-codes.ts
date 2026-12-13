import { randomBytes, randomInt } from 'node:crypto';

/**
 * Secret of a public payment link (guest invoices): 32 CSPRNG bytes, base64url (43 characters).
 * Whoever holds the link can see and pay that one invoice, so it must be unguessable.
 */
export const newPayToken = () => randomBytes(32).toString('base64url');
export const PAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Human-facing reference numbers (invoice numbers, payout references…).
 * Never sequential: every digit comes from the CSPRNG so numbers can't be guessed or used to
 * estimate business volume. The first digit is non-zero so the length is always fixed.
 * Collisions are possible in theory, so callers must keep a UNIQUE constraint and retry.
 */
export function randomDigits(length: number): string {
  let out = String(randomInt(1, 10));
  for (let i = 1; i < length; i++) out += String(randomInt(0, 10));
  return out;
}

/** 14 random digits ≈ 9×10¹³ possibilities. Fits VarChar(20) with the "INV-" prefix. */
export const INVOICE_NUMBER_DIGITS = 14;
export const newInvoiceNumber = () => `INV-${randomDigits(INVOICE_NUMBER_DIGITS)}`;
export const INVOICE_NUMBER_PATTERN = /^INV-\d{5,14}$/;

/** Retries `fn` when it hits a unique-constraint collision on a random value. */
export async function withUniqueRetry<T>(fn: () => Promise<T>, isCollision: (e: unknown) => boolean, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= attempts || !isCollision(error)) throw error;
    }
  }
}
