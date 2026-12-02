import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ClockService } from '../../../core/services/clock.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';

@Component({
  selector: 'ff-dashboard-page',
  standalone: true,
  imports: [RouterLink, StatusBadgeComponent, AlertBannerComponent, EmptyStateComponent],
  templateUrl: './dashboard-page.component.html',
  styleUrl: './dashboard-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class DashboardPageComponent {
  readonly store = inject(OperationsStore);
  readonly clock = inject(ClockService);

  readonly summary = this.store.dashboardSummary;

  readonly criticalAlertsCount = computed(() => {
    const s = this.summary();
    return (
      s.allocationIssueItems.filter((i) => i.severity === 'CRITICAL').length +
      s.expiringBatchItems.filter((i) => i.severity === 'CRITICAL').length +
      s.creditAlertItems.filter((i) => i.severity === 'CRITICAL').length
    );
  });
}
