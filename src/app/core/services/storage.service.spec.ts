import { PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { StorageService } from './storage.service';

describe('StorageService (SSR-safe)', () => {
  it('uses in-memory fallback cleanly on server platform without touching localStorage', () => {
    const getSpy = spyOn(Storage.prototype, 'getItem');
    const setSpy = spyOn(Storage.prototype, 'setItem');
    const removeSpy = spyOn(Storage.prototype, 'removeItem');

    TestBed.configureTestingModule({
      providers: [{ provide: PLATFORM_ID, useValue: 'server' }]
    });

    const storage = TestBed.inject(StorageService);
    expect(storage.isPersistentBrowserStorage).toBeFalse();

    storage.setItem('ssr-key', 'ssr-value');
    expect(storage.getItem('ssr-key')).toBe('ssr-value');

    storage.removeItem('ssr-key');
    expect(storage.getItem('ssr-key')).toBeNull();

    expect(getSpy).not.toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it('persists and clears values in browser platform', () => {
    TestBed.configureTestingModule({
      providers: [{ provide: PLATFORM_ID, useValue: 'browser' }]
    });

    const storage = TestBed.inject(StorageService);
    const key = 'freshflow_test_storage_key';

    storage.setItem(key, '{"ok":true}');
    expect(storage.getItem(key)).toBe('{"ok":true}');

    storage.removeItem(key);
    expect(storage.getItem(key)).toBeNull();
  });
});
