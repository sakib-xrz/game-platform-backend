import { describe, expect, it } from 'vitest';
import { businessDateString, dateRangeEndingAt, shiftDateString } from '@/utils/business-date';

describe('business date (Asia/Dhaka)', () => {
  it('rolls over at Dhaka midnight, not UTC midnight', () => {
    // 18:30 UTC on the 27th is 00:30 on the 28th in Dhaka (UTC+6).
    expect(businessDateString(new Date('2026-11-27T18:30:00Z'), 'Asia/Dhaka')).toBe('2026-11-28');
    // 17:59 UTC is still 23:59 on the 27th in Dhaka.
    expect(businessDateString(new Date('2026-11-27T17:59:00Z'), 'Asia/Dhaka')).toBe('2026-11-27');
  });

  it('shifts dates across month and year boundaries', () => {
    expect(shiftDateString('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDateString('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('builds an inclusive range ending at the given date, oldest first', () => {
    expect(dateRangeEndingAt('2026-11-02', 3)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02']);
    expect(dateRangeEndingAt('2026-11-02', 0)).toEqual(['2026-11-02']);
  });
});
