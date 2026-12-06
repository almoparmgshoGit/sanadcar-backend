import { describe, expect, it } from 'vitest';
import { createVehicleSchema, plateSchema, updateProfileSchema, updateVehicleSchema } from './profile.schemas.js';

describe('plateSchema', () => {
  it('normalises Latin and Arabic plates in either order', () => {
    expect(plateSchema.parse('abd 1234')).toBe('ABD 1234');
    expect(plateSchema.parse('1234-ABD')).toBe('ABD 1234');
    expect(plateSchema.parse('أ ب د ١٢٣')).toBe('أبد 123');
    expect(plateSchema.parse('')).toBe('');
  });

  it('rejects malformed plates', () => {
    for (const bad of ['ABCD 1', 'AB 12345', 'A1B2', 'أB 12', '1234', 'ABD', '<b> 1']) {
      expect(plateSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('vehicle schemas', () => {
  it('accepts a valid car and rejects unknown keys (no mass assignment)', () => {
    expect(createVehicleSchema.safeParse({ make: 'تويوتا', model: 'كامري', year: 2022 }).success).toBe(true);
    expect(createVehicleSchema.safeParse({ make: 'تويوتا', model: 'كامري', year: 2022, userId: 'x' }).success).toBe(false);
  });

  it('bounds the model year', () => {
    expect(createVehicleSchema.safeParse({ make: 'تويوتا', model: 'كامري', year: 1900 }).success).toBe(false);
    expect(createVehicleSchema.safeParse({ make: 'تويوتا', model: 'كامري', year: 3000 }).success).toBe(false);
  });

  it('requires at least one field on update', () => {
    expect(updateVehicleSchema.safeParse({}).success).toBe(false);
  });
});

describe('updateProfileSchema email', () => {
  it('lower-cases, clears with "" or null, rejects junk', () => {
    expect(updateProfileSchema.parse({ email: ' A@B.Com ' }).email).toBe('a@b.com');
    expect(updateProfileSchema.parse({ email: '' }).email).toBeNull();
    expect(updateProfileSchema.parse({ email: null }).email).toBeNull();
    expect(updateProfileSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
  });

  it('rejects protected fields', () => {
    expect(updateProfileSchema.safeParse({ avatarFile: 'x.jpg' }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ role: 'ADMIN' }).success).toBe(false);
  });
});
