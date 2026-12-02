import { TestBed } from '@angular/core/testing';
import { ClockService } from './clock.service';

describe('ClockService', () => {
  let clock: ClockService;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    clock = TestBed.inject(ClockService);
    clock.reset();
  });

  it('initializes deterministically to dataset meta.asOf (2026-12-01)', () => {
    expect(clock.nowIso()).toBe('2026-12-01T09:00:00+02:00');
    expect(clock.todayDate()).toBe('2026-12-01');
    expect(clock.currency).toBe('EGP');
    expect(clock.timezone).toBe('Africa/Cairo');
  });

  it('supports controlled override and reset for tests', () => {
    clock.setAsOf('2026-12-05T12:00:00+02:00');
    expect(clock.todayDate()).toBe('2026-12-05');

    clock.reset();
    expect(clock.todayDate()).toBe('2026-12-01');
  });

  it('rejects invalid ISO or impossible calendar dates when overriding asOf', () => {
    expect(() => clock.setAsOf('2026-02-31T09:00:00+02:00')).toThrowError(/Invalid calendar date/);
    expect(clock.todayDate()).toBe('2026-12-01');
  });
});
