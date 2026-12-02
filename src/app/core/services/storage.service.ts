import { isPlatformBrowser } from '@angular/common';
import { Inject, Injectable, PLATFORM_ID } from '@angular/core';

/**
 * SSR-safe storage abstraction.
 * Uses window.localStorage in browser contexts and falls back to an isolated
 * in-memory map during SSR or when browser storage is unavailable.
 */
@Injectable({ providedIn: 'root' })
export class StorageService {
  private readonly isBrowser: boolean;
  private readonly memoryFallback = new Map<string, string>();

  constructor(@Inject(PLATFORM_ID) platformId: object) {
    this.isBrowser = isPlatformBrowser(platformId);
  }

  getItem(key: string): string | null {
    if (this.isBrowser) {
      try {
        return window.localStorage.getItem(key);
      } catch {
        return this.memoryFallback.get(key) ?? null;
      }
    }
    return this.memoryFallback.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.isBrowser) {
      try {
        window.localStorage.setItem(key, value);
        return;
      } catch {
        // Fall through to in-memory storage if quota/privacy blocks localStorage.
      }
    }
    this.memoryFallback.set(key, value);
  }

  removeItem(key: string): void {
    if (this.isBrowser) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // Ignore storage errors and clear fallback below.
      }
    }
    this.memoryFallback.delete(key);
  }

  get isPersistentBrowserStorage(): boolean {
    if (!this.isBrowser) {
      return false;
    }
    try {
      const probeKey = '__freshflow_storage_probe__';
      window.localStorage.setItem(probeKey, '1');
      window.localStorage.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  }
}
