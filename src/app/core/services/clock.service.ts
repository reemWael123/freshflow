import { Injectable, signal } from '@angular/core';
import seedData from '../api/seed-data.json';
import { extractIsoDate } from '../domain/date.utils';

/**
 * Centralized reference clock anchored to the dataset's `meta.asOf` timestamp.
 * Keeps expiry visibility, promotion/agreement validity, and tests deterministic
 * regardless of the host machine's wall clock or timezone.
 */
@Injectable({ providedIn: 'root' })
export class ClockService {
  private readonly asOfTimestamp = signal<string>(seedData.meta.asOf);
  readonly timezone = seedData.meta.timezone;
  readonly currency = seedData.meta.currency;

  nowIso(): string {
    return this.asOfTimestamp();
  }

  todayDate(): string {
    return extractIsoDate(this.asOfTimestamp());
  }

  setAsOf(isoTimestamp: string): void {
    // Validates the ISO calendar date prefix before updating the reference clock.
    extractIsoDate(isoTimestamp);
    this.asOfTimestamp.set(isoTimestamp);
  }

  reset(): void {
    this.asOfTimestamp.set(seedData.meta.asOf);
  }
}
