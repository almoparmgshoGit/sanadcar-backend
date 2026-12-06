import { isValidRegion } from './saudi-regions.js';
import { isOpenNow } from './shop-hours.js';
import { passwordSchema, phoneSchema, safeMultilineText, safeText } from './validation.js';

describe('input validation', () => {
  it('normalises Arabic digits in phone numbers', () => {
    expect(phoneSchema.parse('٥٥٠١٢٣٤٥٦')).toBe('550123456');
    expect(phoneSchema.safeParse('0550123456').success).toBe(false);
    expect(phoneSchema.safeParse('5501234567890').success).toBe(false);
  });

  it('rejects markup, control and bidi-override characters', () => {
    const name = safeText(2, 60);
    expect(name.safeParse('<img src=x onerror=alert(1)>').success).toBe(false);
    expect(name.safeParse('abc\r\nInjected: header').success).toBe(false);
    expect(name.safeParse('abc\u202Egnp.exe').success).toBe(false);
    expect(name.parse('  ورشة النخبة  ')).toBe('ورشة النخبة');
  });

  it('allows newlines only in multiline text', () => {
    expect(safeMultilineText(500).parse('سطر\r\nسطر')).toBe('سطر\nسطر');
    expect(safeMultilineText(500).safeParse('<b>x</b>').success).toBe(false);
  });

  it('enforces the password policy', () => {
    expect(passwordSchema.safeParse('short1').success).toBe(false);
    expect(passwordSchema.safeParse('onlyletters').success).toBe(false);
    expect(passwordSchema.safeParse('Garage2026x').success).toBe(true);
    expect(passwordSchema.safeParse('Password123').success).toBe(false); // common (case-insensitive)
  });

  it('validates region/governorate against the allow-list (no prototype keys)', () => {
    expect(isValidRegion('الرياض', 'الخرج')).toBe(true);
    expect(isValidRegion('الرياض', 'جدة')).toBe(false);
    expect(isValidRegion('__proto__', 'toString')).toBe(false);
    expect(isValidRegion('constructor', 'name')).toBe(false);
  });
});

describe('isOpenNow (Riyadh time)', () => {
  // 2026-11-11 is a Wednesday. 10:00 Riyadh = 07:00 UTC.
  const at = (utc: string) => new Date(utc);
  const shop = { days: ['WED' as const], opensAt: 8 * 60, closesAt: 23 * 60 };

  it('handles normal hours', () => {
    expect(isOpenNow(shop, at('2026-11-11T07:00:00Z'))).toBe(true);
    expect(isOpenNow(shop, at('2026-11-11T04:00:00Z'))).toBe(false); // 07:00 Riyadh
    expect(isOpenNow({ ...shop, days: ['THU'] }, at('2026-11-11T07:00:00Z'))).toBe(false);
  });

  it('handles hours past midnight', () => {
    const night = { days: ['WED' as const], opensAt: 16 * 60, closesAt: 2 * 60 };
    expect(isOpenNow(night, at('2026-11-11T20:00:00Z'))).toBe(true); // Wed 23:00
    expect(isOpenNow(night, at('2026-11-11T22:30:00Z'))).toBe(true); // Thu 01:30, opened Wed
    expect(isOpenNow(night, at('2026-11-11T23:30:00Z'))).toBe(false); // Thu 02:30
  });
});
