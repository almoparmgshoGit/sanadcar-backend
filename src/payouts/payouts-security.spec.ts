import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { FieldCryptoService } from '../common/crypto/field-crypto.service.js';
import { INVOICE_NUMBER_PATTERN, newInvoiceNumber, randomDigits } from '../common/random-codes.js';
import { commissionOf } from '../settings/settings.service.js';
import { parseSaudiIban } from './iban.js';

const crypto = new FieldCryptoService({
  get: () => randomBytes(32).toString('base64url'),
} as unknown as ConfigService<never, true>);

describe('Saudi IBAN', () => {
  it('accepts a valid IBAN (spaces, Arabic digits) and names the bank', () => {
    expect(parseSaudiIban('SA03 8000 0000 6080 1016 7519')).toEqual({
      iban: 'SA0380000000608010167519',
      bankName: 'مصرف الراجحي',
      last4: '7519',
    });
    expect(parseSaudiIban('sa٠٣٨٠٠٠٠٠٠٠٦٠٨٠١٠١٦٧٥١٩')?.iban).toBe('SA0380000000608010167519');
  });

  it('rejects a typo (checksum), wrong country or length', () => {
    expect(parseSaudiIban('SA0380000000608010167518')).toBeNull();
    expect(parseSaudiIban('AE070331234567890123456')).toBeNull();
    expect(parseSaudiIban('SA038000000060801016751')).toBeNull();
  });
});

describe('field encryption', () => {
  it('round-trips and uses a fresh IV each time', () => {
    const a = crypto.encrypt('SA0380000000608010167519', 'shop-1');
    const b = crypto.encrypt('SA0380000000608010167519', 'shop-1');
    expect(a).not.toBe(b);
    expect(crypto.decrypt(a, 'shop-1')).toBe('SA0380000000608010167519');
  });

  it('refuses a ciphertext moved to another row or tampered with', () => {
    const c = crypto.encrypt('SA0380000000608010167519', 'shop-1');
    expect(() => crypto.decrypt(c, 'shop-2')).toThrow();
    const raw = Buffer.from(c, 'base64url');
    raw[14] ^= 1;
    expect(() => crypto.decrypt(raw.toString('base64url'), 'shop-1')).toThrow();
  });
});

describe('reference numbers', () => {
  it('are random, fixed-length and never sequential', () => {
    const numbers = Array.from({ length: 200 }, newInvoiceNumber);
    for (const n of numbers) expect(n).toMatch(INVOICE_NUMBER_PATTERN);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(randomDigits(12)).toMatch(/^[1-9]\d{11}$/);
  });
});

describe('commission', () => {
  it('is integer halalas', () => {
    expect(commissionOf(10_000, 250)).toBe(250);
    expect(commissionOf(333, 250)).toBe(8);
    expect(commissionOf(0, 250)).toBe(0);
  });
});
