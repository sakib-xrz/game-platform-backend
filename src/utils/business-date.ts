import config from '@/config';

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (time_zone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(time_zone);
  if (!formatter) {
    // en-CA formats as YYYY-MM-DD.
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: time_zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(time_zone, formatter);
  }
  return formatter;
};

/**
 * Calendar date (YYYY-MM-DD) in the business time zone (Asia/Dhaka by
 * default), so "today" for reports and loss limits starts at local midnight,
 * not at 06:00 Dhaka time as with UTC.
 */
export const businessDateString = (
  now: Date = new Date(),
  time_zone: string = config.business_timezone,
): string => formatterFor(time_zone).format(now);

/** Shift a YYYY-MM-DD date by whole days without any time-zone drift. */
export const shiftDateString = (date: string, days: number): string => {
  const base = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) throw new Error(`Invalid date string: ${date}`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
};

/** `days` consecutive dates ending at `end_date` (inclusive), oldest first. */
export const dateRangeEndingAt = (end_date: string, days: number): string[] => {
  const count = Math.max(1, Math.floor(days));
  const dates: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    dates.push(shiftDateString(end_date, -offset));
  }
  return dates;
};
