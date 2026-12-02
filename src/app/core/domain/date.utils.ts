const MS_PER_DAY = 86_400_000;

/**
 * Extracts and validates the YYYY-MM-DD calendar date prefix from an ISO date or
 * timestamp without converting through the host machine's local timezone.
 * Rejects impossible calendar dates such as `2026-02-31`.
 */
export function extractIsoDate(isoDateOrTimestamp: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDateOrTimestamp.trim());
  if (!match) {
    throw new Error(`Invalid ISO date string: "${isoDateOrTimestamp}"`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcDate = new Date(Date.UTC(year, month - 1, day));

  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: "${match[0]}"`);
  }

  return match[0];
}

function toUtcDayNumber(isoDateOrTimestamp: string): number {
  const dateOnly = extractIsoDate(isoDateOrTimestamp);
  const [yearStr, monthStr, dayStr] = dateOnly.split('-');
  const utcMs = Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr));
  return Math.floor(utcMs / MS_PER_DAY);
}

/**
 * Computes whole calendar days from `fromDate` to `toDate` (`toDate - fromDate`).
 * Example: diffCalendarDays('2026-12-04', '2026-12-05') === 1.
 */
export function diffCalendarDays(fromDate: string, toDate: string): number {
  return toUtcDayNumber(toDate) - toUtcDayNumber(fromDate);
}

/**
 * Inclusive calendar-date range check (`validFrom <= targetDate <= validTo`).
 */
export function isDateInRange(
  targetDate: string,
  validFrom: string,
  validTo: string
): boolean {
  const target = toUtcDayNumber(targetDate);
  return target >= toUtcDayNumber(validFrom) && target <= toUtcDayNumber(validTo);
}
