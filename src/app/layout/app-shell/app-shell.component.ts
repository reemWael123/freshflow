import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map, startWith } from 'rxjs';
import { ClockService } from '../../core/services/clock.service';
import { ConfirmService } from '../../core/state/confirm.service';
import { OperationsStore } from '../../core/state/operations.store';
import { AlertBannerComponent } from '../../shared/components/alert-banner/alert-banner.component';
import { ConfirmDialogComponent } from '../../shared/components/confirm-dialog/confirm-dialog.component';
import { ToastContainerComponent } from '../../shared/components/toast-container/toast-container.component';

interface NavItem {
  readonly label: string;
  readonly route: string;
  readonly icon: string;
  readonly badgeCount?: () => number;
}

interface Breadcrumb {
  readonly label: string;
  readonly route: string | null;
}

@Component({
  selector: 'ff-app-shell',
  standalone: true,
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    FormsModule,
    AlertBannerComponent,
    ConfirmDialogComponent,
    ToastContainerComponent
  ],
  templateUrl: './app-shell.component.html',
  styleUrl: './app-shell.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AppShellComponent {
  readonly store = inject(OperationsStore);
  readonly clock = inject(ClockService);
  private readonly confirm = inject(ConfirmService);
  private readonly router = inject(Router);

  readonly mobileMenuOpen = signal(false);
  readonly simulationDrawerOpen = signal(false);
  readonly selectedConflictBatchId = signal('B-002');
  readonly conflictDeductQty = signal(10);

  readonly navItems: readonly NavItem[] = [
    { label: 'Dashboard', route: '/dashboard', icon: '◈' },
    {
      label: 'Orders',
      route: '/orders',
      icon: '▤',
      badgeCount: () => this.store.dashboardSummary().pendingReviewCount
    },
    {
      label: 'Inventory',
      route: '/inventory',
      icon: '◫',
      badgeCount: () => this.store.dashboardSummary().expiringBatchesCount
    },
    {
      label: 'Allocation',
      route: '/allocation',
      icon: '⇄',
      badgeCount: () => this.store.dashboardSummary().allocationIssuesCount
    },
    {
      label: 'Customers',
      route: '/customers',
      icon: '◉',
      badgeCount: () => this.store.dashboardSummary().creditAlertsCount
    },
    {
      label: 'Fulfillment & Dispatch',
      route: '/fulfillment',
      icon: '▸',
      badgeCount: () => this.store.dashboardSummary().dispatchQueueCount
    },
    {
      label: 'Substitutions',
      route: '/substitutions',
      icon: '↻',
      badgeCount: () => this.store.dashboardSummary().pendingSubstitutionsCount
    }
  ];

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((e): e is NavigationEnd => e instanceof NavigationEnd),
      map((e) => e.urlAfterRedirects),
      startWith(this.router.url)
    ),
    { initialValue: this.router.url }
  );

  readonly breadcrumbs = computed<readonly Breadcrumb[]>(() => {
    const clean = this.currentUrl().split('?')[0];
    const segments = clean.split('/').filter(Boolean);
    if (segments.length === 0 || segments[0] === 'dashboard') {
      return [{ label: 'Operations Dashboard', route: null }];
    }

    const labels: Record<string, string> = {
      orders: 'Orders',
      inventory: 'Inventory',
      allocation: 'Allocation',
      customers: 'Customers',
      fulfillment: 'Fulfillment & Dispatch',
      substitutions: 'Substitutions'
    };

    const crumbs: Breadcrumb[] = [{ label: 'Dashboard', route: '/dashboard' }];
    let acc = '';
    segments.forEach((seg, idx) => {
      acc += `/${seg}`;
      const isLast = idx === segments.length - 1;
      const mapped = labels[seg] ?? seg;
      crumbs.push({ label: mapped, route: isLast ? null : acc });
    });
    return crumbs;
  });

  readonly currentTitle = computed(() => {
    const crumbs = this.breadcrumbs();
    return crumbs[crumbs.length - 1]?.label ?? 'FreshFlow';
  });

  constructor() {
    afterNextRender(() => {
      void this.store.hydrateInBrowserAndRefresh();
    });
  }

  toggleMobileMenu(): void {
    this.mobileMenuOpen.update((v) => !v);
  }

  closeMobileMenu(): void {
    this.mobileMenuOpen.set(false);
  }

  toggleSimulationDrawer(): void {
    this.simulationDrawerOpen.update((v) => !v);
  }

  async refreshData(): Promise<void> {
    await this.store.refreshAll();
  }

  async triggerEvt001(): Promise<void> {
    await this.store.triggerConcurrentInventoryEvent({
      batchId: 'B-001',
      deductQty: 10,
      description: 'EVT-001: Simulated concurrent allocation reduces B-001 available stock by 10 KG.'
    });
  }

  async triggerSelectedBatchConflict(): Promise<void> {
    await this.store.triggerConcurrentInventoryEvent({
      batchId: this.selectedConflictBatchId(),
      deductQty: Number(this.conflictDeductQty()) || 10
    });
  }

  async confirmResetDataset(): Promise<void> {
    const approved = await this.confirm.confirm({
      title: 'Reset Simulation Dataset',
      message:
        'This will discard all runtime allocations, shipments, reviews, substitutions, and simulated price changes, restoring the exact original seed-data.json state.',
      confirmLabel: 'Reset to Seed Data',
      tone: 'danger'
    });
    if (approved) {
      await this.store.resetDataset();
    }
  }
}
