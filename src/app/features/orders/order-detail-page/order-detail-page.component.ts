import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  OnInit,
  signal
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  computeRemainingLedgerAllocation,
  evaluateSubstitution,
  resolveFulfillmentItemSource
} from '../../../core/domain';
import { OrderAllocation, PriceSnapshotComparison, SubstitutionEvaluation } from '../../../core/models';
import { ConfirmService } from '../../../core/state/confirm.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { EgpCurrencyPipe } from '../../../shared/pipes/egp-currency.pipe';

type OrderDetailTab = 'lines' | 'allocation' | 'fulfillment' | 'substitutions';

@Component({
  selector: 'ff-order-detail-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    EgpCurrencyPipe
  ],
  templateUrl: './order-detail-page.component.html',
  styleUrl: './order-detail-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class OrderDetailPageComponent implements OnInit {
  readonly id = input.required<string>();
  readonly store = inject(OperationsStore);
  private readonly confirm = inject(ConfirmService);
  private readonly route = inject(ActivatedRoute);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly activeTab = signal<OrderDetailTab>('lines');
  readonly resolvingItemId = signal<string | null>(null);

  readonly resolveForm = this.fb.nonNullable.group({
    note: ['', [Validators.required, Validators.minLength(3)]]
  });

  readonly details = computed(() => this.store.getOrderDetailsView(this.id()));

  readonly priceComparisonByItemId = computed<ReadonlyMap<string, PriceSnapshotComparison>>(() => {
    const d = this.details();
    return new Map((d?.priceComparisons ?? []).map((c) => [c.orderItemId, c]));
  });

  readonly substitutionViews = computed<readonly SubstitutionEvaluation[]>(() => {
    const d = this.details();
    if (!d) {
      return [];
    }
    const products = this.store.productById();
    return d.substitutions
      .map((sub) => {
        const item = d.order.items.find((i) => i.id === sub.orderItemId);
        const req = products.get(sub.requestedProductId);
        const prop = products.get(sub.proposedProductId);
        return item && req && prop ? evaluateSubstitution(sub, item, req, prop) : null;
      })
      .filter((v): v is SubstitutionEvaluation => v !== null);
  });

  readonly hasAnyIntegrityIssues = computed(
    () => this.details()?.lineProgress.some((lp) => lp.hasIntegrityIssues || lp.isOverFulfilled) ?? false
  );

  readonly hasLegacyProvenance = computed(
    () => this.details()?.lineProgress.some((lp) => lp.hasLegacyUnknownProvenance) ?? false
  );

  readonly canApproveOrder = computed(() => {
    const d = this.details();
    return (
      !!d &&
      d.order.status === 'PENDING_REVIEW' &&
      d.creditExposure.canAcceptCommercially &&
      this.store.mutation().phase !== 'pending'
    );
  });

  readonly canReleaseOrderHold = computed(() => {
    const d = this.details();
    return (
      !!d &&
      d.order.status === 'ON_HOLD' &&
      !d.creditExposure.isAccountOnHold &&
      !d.creditExposure.isCreditLimitExceeded &&
      !d.creditExposure.hasIntegrityIssues &&
      this.store.mutation().phase !== 'pending'
    );
  });

  readonly canPlaceOnHold = computed(() => {
    const d = this.details();
    return (
      !!d &&
      (d.order.status === 'PENDING_REVIEW' || d.order.status === 'APPROVED') &&
      this.store.mutation().phase !== 'pending'
    );
  });

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const tabParam = qp.get('tab') as OrderDetailTab | null;
        if (
          tabParam === 'lines' ||
          tabParam === 'allocation' ||
          tabParam === 'fulfillment' ||
          tabParam === 'substitutions'
        ) {
          this.activeTab.set(tabParam);
        }
      });
  }

  getProductName(productId: string): string {
    return this.store.productById().get(productId)?.name ?? productId;
  }

  getProductUnit(productId: string): string {
    return this.store.productById().get(productId)?.unit ?? '';
  }

  getRemainingAllocationQty(alloc: OrderAllocation): number {
    const d = this.details();
    if (!d) {
      return 0;
    }
    const summary = computeRemainingLedgerAllocation(
      alloc.orderItemId,
      d.allocations,
      d.fulfillments
    );
    return summary.remainingByAllocationId.get(alloc.id) ?? 0;
  }

  getFulfillmentSource(item: {
    orderItemId: string;
    productId: string;
    qty: number;
    source?: 'LEDGER_ALLOCATION' | 'LEGACY_ALLOCATION';
    allocationId?: string | null;
  }): 'LEDGER_ALLOCATION' | 'LEGACY_ALLOCATION' {
    return resolveFulfillmentItemSource(item);
  }

  async approveOrder(): Promise<void> {
    const d = this.details();
    if (!d) {
      return;
    }
    const ok = await this.confirm.confirm({
      title: `Approve Order ${d.order.id}`,
      message: `Confirm commercial acceptance for ${d.customer.name}?\nProjected exposure: ${d.creditExposure.totalProjectedExposure.toLocaleString('en-US')} / ${d.customer.creditLimit.toLocaleString('en-US')} EGP.`,
      confirmLabel: 'Approve for Allocation',
      tone: 'primary'
    });
    if (ok) {
      await this.store.reviewOrder({
        orderId: d.order.id,
        action: 'APPROVE',
        expectedOrderVersion: d.order.version
      });
    }
  }

  async releaseHold(): Promise<void> {
    const d = this.details();
    if (!d) {
      return;
    }
    const ok = await this.confirm.confirm({
      title: `Release Order Hold on ${d.order.id}`,
      message: `Customer ${d.customer.name} is ACTIVE and within credit limit. Release order-level hold and move to APPROVED?`,
      confirmLabel: 'Release Hold',
      tone: 'warning'
    });
    if (ok) {
      await this.store.reviewOrder({
        orderId: d.order.id,
        action: 'RELEASE_HOLD',
        expectedOrderVersion: d.order.version
      });
    }
  }

  async placeOnHold(): Promise<void> {
    const d = this.details();
    if (!d) {
      return;
    }
    const ok = await this.confirm.confirm({
      title: `Place Order ${d.order.id} On Hold`,
      message: 'This prevents further allocation or commercial processing until the hold is explicitly released.',
      confirmLabel: 'Place On Hold',
      tone: 'danger'
    });
    if (ok) {
      await this.store.reviewOrder({
        orderId: d.order.id,
        action: 'PLACE_ON_HOLD',
        expectedOrderVersion: d.order.version
      });
    }
  }

  async releaseAllocation(alloc: OrderAllocation): Promise<void> {
    const batch = this.store.batchById().get(alloc.batchId);
    if (!batch) {
      return;
    }
    const remaining = this.getRemainingAllocationQty(alloc);
    const ok = await this.confirm.confirm({
      title: `Release Allocation ${alloc.id}`,
      message: `Return ${remaining} un-dispatched unit(s) back to batch ${batch.id} (expected version v${batch.version})?`,
      confirmLabel: 'Release Stock',
      tone: 'warning'
    });
    if (ok) {
      await this.store.releaseAllocation({
        allocationId: alloc.id,
        expectedBatchVersion: batch.version
      });
    }
  }

  startResolveLine(orderItemId: string): void {
    this.resolvingItemId.set(orderItemId);
    this.resolveForm.reset({ note: '' });
  }

  cancelResolveLine(): void {
    this.resolvingItemId.set(null);
  }

  async submitResolveLine(orderItemId: string): Promise<void> {
    const d = this.details();
    if (!d || this.resolveForm.invalid) {
      this.resolveForm.markAllAsTouched();
      return;
    }
    const res = await this.store.resolveOrderLine({
      orderId: d.order.id,
      orderItemId,
      note: this.resolveForm.controls.note.value
    });
    if (res.ok) {
      this.resolvingItemId.set(null);
    }
  }

  async decideSubstitution(
    subId: string,
    decision: 'APPROVED' | 'REJECTED'
  ): Promise<void> {
    const ok = await this.confirm.confirm({
      title: `${decision === 'APPROVED' ? 'Approve' : 'Reject'} Substitution ${subId}`,
      message:
        decision === 'APPROVED'
          ? 'Approving records customer acceptance ONLY. Replacement stock will NOT be allocated automatically; you must allocate eligible batches separately.'
          : 'Rejecting keeps the originally requested product active on this order line.',
      confirmLabel: decision === 'APPROVED' ? 'Confirm Approval' : 'Confirm Rejection',
      tone: decision === 'APPROVED' ? 'primary' : 'danger'
    });
    if (ok) {
      await this.store.updateSubstitutionStatus({
        substitutionId: subId,
        status: decision
      });
    }
  }
}
