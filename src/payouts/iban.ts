import { normalizeDigits } from '../common/validation.js';

/** Saudi bank codes (IBAN digits 5–6) → bank name. Used to name the bank from the IBAN itself. */
const SAUDI_BANKS: Record<string, string> = {
  '05': 'مصرف الإنماء',
  '10': 'البنك الأهلي السعودي',
  '15': 'بنك البلاد',
  '20': 'بنك الرياض',
  '30': 'البنك العربي الوطني',
  '40': 'البنك السعودي الأول',
  '45': 'البنك السعودي الأول',
  '50': 'البنك السعودي الأول',
  '55': 'البنك السعودي الفرنسي',
  '60': 'بنك الجزيرة',
  '65': 'البنك السعودي للاستثمار',
  '80': 'مصرف الراجحي',
  '90': 'بنك الخليج الدولي',
  '95': 'بنك الإمارات دبي الوطني',
};

/** Strips spaces/dashes, uppercases, converts Arabic digits. */
export const normalizeIban = (raw: string) => normalizeDigits(raw).replace(/[\s-]/g, '').toUpperCase();

/** ISO 13616 mod-97 check (catches typos before money is sent to the wrong account). */
function mod97(iban: string) {
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const value = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

/** A Saudi IBAN: "SA" + 22 digits with a valid checksum and a known bank code. */
export function parseSaudiIban(raw: string): { iban: string; bankName: string; last4: string } | null {
  const iban = normalizeIban(raw);
  if (!/^SA\d{22}$/.test(iban) || !mod97(iban)) return null;
  const bankName = SAUDI_BANKS[iban.slice(4, 6)];
  if (!bankName) return null;
  return { iban, bankName, last4: iban.slice(-4) };
}

export const maskIban = (last4: string) => `SA•• •••• •••• •••• •••• ${last4}`;
