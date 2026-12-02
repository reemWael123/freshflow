import { diffCalendarDays, extractIsoDate, isDateInRange } from './date.utils';

describe('date.utils', () => {
  it('computes calendar-day differences deterministically regardless of timestamp offset', () => {
    expect(extractIsoDate('2026-12-01T09:00:00+02:00')).toBe('2026-12-01');
    expect(diffCalendarDays('2026-12-04', '2026-12-05')).toBe(1);
    expect(diffCalendarDays('2026-12-06', '2026-12-04')).toBe(-2);
    expect(isDateInRange('2026-12-01', '2026-12-01', '2026-12-10')).toBeTrue();
    expect(isDateInRange('2026-12-11', '2026-12-01', '2026-12-10')).toBeFalse();
  });

  it('rejects malformed or impossible calendar dates such as 2026-02-31', () => {
    expect(() => extractIsoDate('not-a-date')).toThrowError(/Invalid ISO date/);
    expect(() => extractIsoDate('2026-02-31')).toThrowError(/Invalid calendar date/);
    expect(() => extractIsoDate('2026-13-01')).toThrowError(/Invalid calendar date/);
  });
});
