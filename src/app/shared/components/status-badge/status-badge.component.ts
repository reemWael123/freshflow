import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { StatusLabelPipe } from '../../pipes/status-label.pipe';

export type BadgeTone =
  | 'neutral'
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  | 'conflict';

@Component({
  selector: 'ff-status-badge',
  standalone: true,
  imports: [StatusLabelPipe],
  templateUrl: './status-badge.component.html',
  styleUrl: './status-badge.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class StatusBadgeComponent {
  readonly status = input.required<string>();
  readonly label = input<string | null>(null);
  readonly tone = input<BadgeTone | null>(null);

  readonly resolvedTone = computed<BadgeTone>(() => {
    const explicit = this.tone();
    if (explicit) {
      return explicit;
    }

    const s = this.status().toUpperCase();
    if (
      s === 'ACTIVE' ||
      s === 'APPROVED' ||
      s === 'ALLOCATED' ||
      s === 'FULFILLED' ||
      s === 'DISPATCHED' ||
      s === 'AVAILABLE' ||
      s === 'OK' ||
      s === 'ELIGIBLE' ||
      s === 'RESOLVED'
    ) {
      return 'success';
    }
    if (
      s === 'PENDING_REVIEW' ||
      s === 'PARTIALLY_ALLOCATED' ||
      s === 'PARTIALLY_FULFILLED' ||
      s === 'PENDING_CUSTOMER_APPROVAL' ||
      s === 'PENDING' ||
      s === 'WARNING' ||
      s === 'LEGACY_ALLOCATION'
    ) {
      return 'warning';
    }
    if (
      s === 'ON_HOLD' ||
      s === 'ACCOUNT_ON_HOLD' ||
      s === 'CREDIT_BLOCK' ||
      s === 'ORDER_ON_HOLD' ||
      s === 'CRITICAL' ||
      s === 'EXPIRED' ||
      s === 'QUARANTINED' ||
      s === 'REJECTED' ||
      s === 'CANCELLED' ||
      s === 'INELIGIBLE' ||
      s === 'OVER_FULFILLED' ||
      s === 'DATA_INTEGRITY_ERROR'
    ) {
      return 'danger';
    }
    if (s === 'VERSION_CONFLICT') {
      return 'conflict';
    }
    return 'info';
  });
}
