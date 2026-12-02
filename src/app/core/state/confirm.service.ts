import { Injectable, signal } from '@angular/core';

export interface ConfirmDialogOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: 'primary' | 'danger' | 'warning';
}

interface PendingConfirmState {
  readonly options: ConfirmDialogOptions;
  readonly resolve: (confirmed: boolean) => void;
}

@Injectable({ providedIn: 'root' })
export class ConfirmService {
  private readonly pendingSignal = signal<PendingConfirmState | null>(null);
  readonly pending = this.pendingSignal.asReadonly();

  confirm(options: ConfirmDialogOptions): Promise<boolean> {
    const existing = this.pendingSignal();
    if (existing) {
      existing.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      this.pendingSignal.set({ options, resolve });
    });
  }

  accept(): void {
    const state = this.pendingSignal();
    if (!state) {
      return;
    }
    this.pendingSignal.set(null);
    state.resolve(true);
  }

  cancel(): void {
    const state = this.pendingSignal();
    if (!state) {
      return;
    }
    this.pendingSignal.set(null);
    state.resolve(false);
  }
}
