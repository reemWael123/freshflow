import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  OnInit,
  signal
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormRecord, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import {
  annotateFefoRecommendations,
  computeRemainingLedgerAllocation,
  evaluateBatchEligibility,
  validateEligibleMultiBatchAllocationPlan,
  validateNewLedgerAllocationForLine
} from '../../../core/domain';
import {
  BatchEligibilityResult,
  MultiBatchAllocationEntry,
  OrderAllocation,
  OrderLineProgress
} from '../../../core/models';
import { ClockService } from '../../../core/services/clock.service';
import { ConfirmService } from '../../../core/state/confirm.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';

@Component({
  selector: 'ff-allocation-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent
  ],
  templateUrl: './allocation-page.component.html',
  styleUrl: './allocation-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AllocationPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  readonly clock = inject(ClockService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly confirm = inject(ConfirmService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly controlSubs = new Map<string, Subscription>();

  readonly selectedOrderId = signal<string>('');
  readonly selectedItemId = signal<string>('');
  readonly pendingRetryOperationId = signal<string | null>(null);
  readonly planInputVersion = signal(0);

  readonly batchQtyForm = new FormRecord<FormControl<number | null>>({});

  readonly candidateOrders = computed(() =>
    this.store
      .orders()
      .filter((o) => o.status !== 'FULFILLED')
      .slice()
      .sort((a, b) => a.requestedDeliveryDate.localeCompare(b.requestedDeliveryDate))
  );

  readonly selectedOrderDetails = computed(() => {
    const oid = this.selectedOrderId();
    return oid ? this.store.getOrderDetailsView(oid) : null;
  });

  readonly isOrderAllocatable = computed(() => {
    const status = this.selectedOrderDetails()?.order.status;
    return (
      status === 'APPROVED' ||
      status === 'PARTIALLY_ALLOCATED' ||
      status === 'ALLOCATED' ||
      status === 'PARTIALLY_FULFILLED'
    );
  });

  readonly selectedLineProgress = computed<OrderLineProgress | null>(() => {
    const d = this.selectedOrderDetails();
    if (!d) {
      return null;
    }
    const itemId = this.selectedItemId();
    return d.lineProgress.find((lp) => lp.orderItemId === itemId) ?? d.lineProgress[0] ?? null;
  });

  readonly evaluatedBatches = computed<readonly BatchEligibilityResult[]>(() => {
    const d = this.selectedOrderDetails();
    const lp = this.selectedLineProgress();
    if (!d || !lp) {
      return [];
    }
    const productBatches = this.store
      .batches()
      .filter((b) => b.productId === lp.effectiveProductId);

    const evaluations = productBatches.map((batch) =>
      evaluateBatchEligibility(
        batch,
        d.customer,
        d.order.requestedDeliveryDate,
        this.clock.todayDate()
      )
    );
    return annotateFefoRecommendations(evaluations);
  });

  readonly totalEligibleStock = computed(() =>
    this.evaluatedBatches()
      .filter((e) => e.eligible)
      .reduce((sum, e) => sum + e.metrics.availableQty, 0)
  );

  readonly lineAllocations = computed<readonly OrderAllocation[]>(() => {
    const d = this.selectedOrderDetails();
    const lp = this.selectedLineProgress();
    if (!d || !lp) {
      return [];
    }
    return d.allocations.filter((a) => a.orderItemId === lp.orderItemId);
  });

  readonly plannedEntries = computed<readonly MultiBatchAllocationEntry[]>(() => {
    this.planInputVersion();
    const evals = this.evaluatedBatches();
    const entries: MultiBatchAllocationEntry[] = [];
    for (const ev of evals) {
      const ctrl = this.batchQtyForm.get(ev.batch.id);
      const val = Number(ctrl?.value ?? 0);
      if (Number.isFinite(val) && val > 0) {
        entries.push({
          batchId: ev.batch.id,
          quantity: val,
          expectedBatchVersion: ev.batch.version
        });
      }
    }
    return entries;
  });

  readonly plannedTotalQty = computed(() =>
    this.plannedEntries().reduce((sum, e) => sum + e.quantity, 0)
  );

  readonly planValidation = computed(() => {
    const d = this.selectedOrderDetails();
    const lp = this.selectedLineProgress();
    const entries = this.plannedEntries();
    if (!d || !lp) {
      return { valid: false, errors: [] as string[], outcomeLabel: '' };
    }
    if (entries.length === 0) {
      return { valid: false, errors: [] as string[], outcomeLabel: 'Enter quantities to plan allocation' };
    }

    const overlap = validateNewLedgerAllocationForLine(lp, this.plannedTotalQty());
    if (!overlap.allowed) {
      return {
        valid: false,
        errors: [overlap.reason ?? 'Allocation violates commitment policy.'],
        outcomeLabel: 'Blocked'
      };
    }

    const batchMap = new Map(this.evaluatedBatches().map((e) => [e.batch.id, e.batch]));
    const proposed = entries
      .map((e) => ({ batch: batchMap.get(e.batchId)!, quantity: e.quantity }))
      .filter((p) => !!p.batch);

    const multi = validateEligibleMultiBatchAllocationPlan(
      lp.unallocatedRemainingQty,
      proposed,
      d.customer,
      d.order.requestedDeliveryDate,
      this.clock.todayDate()
    );

    const outcomeLabel = !multi.valid
      ? 'Invalid Plan'
      : multi.totalRequestedQty === lp.unallocatedRemainingQty
        ? 'Full Allocation'
        : 'Partial Allocation';

    return {
      valid: multi.valid,
      errors: multi.errors,
      outcomeLabel
    };
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      for (const sub of this.controlSubs.values()) {
        sub.unsubscribe();
      }
      this.controlSubs.clear();
    });

    effect(() => {
      const evals = this.evaluatedBatches();
      const existingKeys = new Set(Object.keys(this.batchQtyForm.controls));
      const targetKeys = new Set(evals.map((e) => e.batch.id));

      for (const key of existingKeys) {
        if (!targetKeys.has(key)) {
          this.controlSubs.get(key)?.unsubscribe();
          this.controlSubs.delete(key);
          this.batchQtyForm.removeControl(key);
        }
      }
      for (const ev of evals) {
        if (!this.batchQtyForm.get(ev.batch.id)) {
          const ctrl = new FormControl<number | null>(null);
          const sub = ctrl.valueChanges.subscribe(() => {
            this.pendingRetryOperationId.set(null);
            this.planInputVersion.update((v) => v + 1);
          });
          this.controlSubs.set(ev.batch.id, sub);
          this.batchQtyForm.addControl(ev.batch.id, ctrl);
        }
        const ctrl = this.batchQtyForm.get(ev.batch.id)!;
        if (!ev.eligible && ctrl.enabled) {
          ctrl.setValue(null, { emitEvent: false });
          ctrl.disable({ emitEvent: false });
        } else if (ev.eligible && ctrl.disabled) {
          ctrl.enable({ emitEvent: false });
        }
      }
    });
  }

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const orderParam = qp.get('orderId');
        const itemParam = qp.get('itemId');

        if (orderParam) {
          this.selectedOrderId.set(orderParam);
          const order = this.store.orderById().get(orderParam);
          this.selectedItemId.set(itemParam ?? order?.items[0]?.id ?? '');
          this.clearBatchInputs();
        } else if (!this.selectedOrderId()) {
          const defaultOrder =
            this.candidateOrders().find(
              (o) =>
                o.status === 'APPROVED' ||
                o.status === 'PARTIALLY_ALLOCATED' ||
                o.status === 'PARTIALLY_FULFILLED'
            ) ?? this.candidateOrders()[0];
          if (defaultOrder) {
            this.selectedOrderId.set(defaultOrder.id);
            this.selectedItemId.set(defaultOrder.items[0]?.id ?? '');
          }
        }
      });
  }

  openOrderReview(orderId: string): void {
    void this.router.navigate(['/orders', orderId]);
  }

  onSelectOrder(orderId: string): void {
    this.selectedOrderId.set(orderId);
    const order = this.store.orderById().get(orderId);
    this.selectedItemId.set(order?.items[0]?.id ?? '');
    this.clearBatchInputs();
  }

  onSelectLine(itemId: string): void {
    this.selectedItemId.set(itemId);
    this.clearBatchInputs();
  }

  clearBatchInputs(): void {
    Object.values(this.batchQtyForm.controls).forEach((c) => c.setValue(null, { emitEvent: false }));
    this.pendingRetryOperationId.set(null);
    this.planInputVersion.update((v) => v + 1);
  }

  /**
   * Advisory helper: fills suggested quantities using FEFO order, which the operator
   * remains completely free to edit or override.
   */
  applyAdvisoryFefoSuggestion(): void {
    const lp = this.selectedLineProgress();
    if (!lp || lp.unallocatedRemainingQty <= 0) {
      return;
    }
    this.clearBatchInputs();

    let need = lp.unallocatedRemainingQty;
    const rankedEligible = this.evaluatedBatches()
      .filter((e) => e.eligible && e.fefoRank !== null)
      .slice()
      .sort((a, b) => (a.fefoRank ?? 999) - (b.fefoRank ?? 999));

    for (const ev of rankedEligible) {
      if (need <= 0) {
        break;
      }
      const take = Math.min(need, ev.metrics.availableQty);
      if (take > 0) {
        this.batchQtyForm.get(ev.batch.id)?.setValue(take, { emitEvent: false });
        need -= take;
      }
    }
    this.planInputVersion.update((v) => v + 1);
  }

  getProductName(productId: string): string {
    return this.store.productById().get(productId)?.name ?? productId;
  }

  getProductUnit(productId: string): string {
    return this.store.productById().get(productId)?.unit ?? '';
  }

  getWarehouseName(warehouseId: string): string {
    return this.store.warehouseById().get(warehouseId)?.name ?? warehouseId;
  }

  getReleasableQty(alloc: OrderAllocation): number {
    const d = this.selectedOrderDetails();
    if (!d) {
      return 0;
    }
    const sum = computeRemainingLedgerAllocation(alloc.orderItemId, d.allocations, d.fulfillments);
    return sum.remainingByAllocationId.get(alloc.id) ?? 0;
  }

  async submitAllocationPlan(): Promise<void> {
    const d = this.selectedOrderDetails();
    const lp = this.selectedLineProgress();
    if (!d || !lp || !this.isOrderAllocatable() || !this.planValidation().valid) {
      return;
    }

    const entries = this.plannedEntries();
    const opId =
      this.pendingRetryOperationId() ?? this.store.generateOperationId('MALLOC');
    this.pendingRetryOperationId.set(opId);

    const result = await this.store.allocateMultiple(
      {
        orderId: d.order.id,
        orderItemId: lp.orderItemId,
        entries,
        substitutionId: lp.activeSubstitutionId
      },
      opId
    );

    if (result.ok) {
      this.clearBatchInputs();
    } else if (result.error.code === 'VERSION_CONFLICT') {
      // Never auto-retry a stale version conflict; force a new operationId after refresh.
      this.pendingRetryOperationId.set(null);
    }
  }

  async releaseAllocation(alloc: OrderAllocation): Promise<void> {
    const batch = this.store.batchById().get(alloc.batchId);
    if (!batch) {
      return;
    }
    const qty = this.getReleasableQty(alloc);
    const ok = await this.confirm.confirm({
      title: `Release Allocation ${alloc.id}`,
      message: `Release ${qty} unit(s) back to batch ${batch.id} (v${batch.version})?`,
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
}
