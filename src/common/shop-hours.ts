import type { WeekDay } from '../generated/prisma/client.js';

const DAYS: WeekDay[] = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const RIYADH_OFFSET_MS = 3 * 60 * 60 * 1000; // Saudi Arabia: UTC+3, no DST

/** Whether a shop is open now (Riyadh time). Handles hours that pass midnight, e.g. 16:00 → 02:00. */
export function isOpenNow(shop: { days: WeekDay[]; opensAt: number; closesAt: number }, now = new Date()): boolean {
  const local = new Date(now.getTime() + RIYADH_OFFSET_MS);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  const today = DAYS[local.getUTCDay()];
  const yesterday = DAYS[(local.getUTCDay() + 6) % 7];
  const { opensAt, closesAt, days } = shop;

  if (opensAt === closesAt) return days.includes(today); // open 24h on listed days
  if (opensAt < closesAt) return days.includes(today) && minutes >= opensAt && minutes < closesAt;
  // Overnight: open from opensAt today, or until closesAt after yesterday's opening.
  return (days.includes(today) && minutes >= opensAt) || (days.includes(yesterday) && minutes < closesAt);
}

/** Great-circle distance in km. */
export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
