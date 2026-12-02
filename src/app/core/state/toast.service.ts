import { Injectable, signal } from '@angular/core';

export type ToastTone = 'success' | 'error' | 'warning' | 'conflict' | 'info';

export interface ToastMessage {
  readonly id: number;
  readonly tone: ToastTone;
  readonly title: string;
  readonly detail?: string;
}

@Injectable({ providedIn: 'root' })
export class ToastService {
  private nextId = 1;
  private readonly itemsSignal = signal<readonly ToastMessage[]>([]);
  readonly items = this.itemsSignal.asReadonly();

  show(tone: ToastTone, title: string, detail?: string, durationMs = 5500): number {
    const id = this.nextId++;
    this.itemsSignal.update((current) => [...current, { id, tone, title, detail }]);

    if (durationMs > 0 && typeof setTimeout !== 'undefined') {
      setTimeout(() => this.dismiss(id), durationMs);
    }
    return id;
  }

  success(title: string, detail?: string): number {
    return this.show('success', title, detail);
  }

  error(title: string, detail?: string): number {
    return this.show('error', title, detail, 7500);
  }

  warning(title: string, detail?: string): number {
    return this.show('warning', title, detail, 6500);
  }

  conflict(title: string, detail?: string): number {
    return this.show('conflict', title, detail, 9000);
  }

  info(title: string, detail?: string): number {
    return this.show('info', title, detail);
  }

  dismiss(id: number): void {
    this.itemsSignal.update((current) => current.filter((item) => item.id !== id));
  }

  clear(): void {
    this.itemsSignal.set([]);
  }
}
