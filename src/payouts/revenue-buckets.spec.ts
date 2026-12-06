import { describe, expect, it } from 'vitest';
import { revenueBuckets } from './payouts.service.js';

describe('revenueBuckets (Saudi time, UTC+3)', () => {
  // 2026-11-30 22:30 UTC is already 1 December in Riyadh.
  const lateNight = new Date('2026-11-30T22:30:00Z');

  it('uses the Saudi calendar day for the current month', () => {
    const { from, to, buckets } = revenueBuckets('month', lateNight);
    expect(from.toISOString()).toBe('2026-11-30T21:00:00.000Z');
    expect(to.toISOString()).toBe('2026-12-31T21:00:00.000Z');
    expect(buckets).toEqual(['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29']);
  });

  it('drops the 29th bucket in a 28-day February', () => {
    expect(revenueBuckets('month', new Date('2027-02-10T10:00:00Z')).buckets).toHaveLength(4);
  });

  it('covers the last 7 days including today', () => {
    const { from, to, buckets } = revenueBuckets('week', lateNight);
    expect(buckets[0]).toBe('2026-11-25');
    expect(buckets[6]).toBe('2026-12-01');
    expect(to.getTime() - from.getTime()).toBe(7 * 24 * 3600_000);
  });

  it('has twelve month buckets for the year', () => {
    const { buckets, from } = revenueBuckets('year', new Date('2026-06-15T12:00:00Z'));
    expect(buckets).toHaveLength(12);
    expect(buckets[11]).toBe('2026-12-01');
    expect(from.toISOString()).toBe('2025-12-31T21:00:00.000Z');
  });
});
