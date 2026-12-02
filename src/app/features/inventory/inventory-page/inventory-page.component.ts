import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { computeRemainingLedgerAllocation } from '../../../core/domain';
import { BatchStatus, OrderAllocation } from '../../../core/models';
import { ClockService } from '../../../core/services/clock.service';
import { ConfirmService } from '../../../core/state/confirm.service';
import { EnrichedInventoryBatch, OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';

type BatchSortField = 'id' | 'expiryDate' | 'availableQty' | 'receivedQty' | 'allocatedQty';

@Component({
  selector: 'ff-inventory-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent
  ],
  templateUrl: './inventory-page.component.html',
  styleUrl: './inventory-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class InventoryPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  readonly clock = inject(ClockService);
  private readonly route = inject(ActivatedRoute);
  private readonly confirm = inject(ConfirmService);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly filterForm = this.fb.nonNullable.group({
    search: [''],
    productId: [''],
    status: ['ALL' as BatchStatus | 'ALL'],
    expiry: ['ALL' as 'ALL' | 'EXPIRING' | 'CRITICAL' | 'OK'],
    availability: ['ALL' as 'ALL' | 'AVAILABLE_ONLY' | 'LOW_STOCK' | 'ZERO']
  });

  private readonly filterTick = signal(0);
  readonly sortField = signal<BatchSortField>('expiryDate');
  readonly sortDir = signal<'asc' | 'desc'>('asc');
  readonly page = signal(1);
  readonly pageSize = 10;
  readonly selectedBatchId = signal<string | null>(null);

  readonly productRollups = computed(() => {
    const map = new Map<
      string,
      { productId: string; name: string; unit: string; received: number; allocated: number; dispatched: number; available: number; batches: number }
    >();
    for (const entry of this.store.enrichedBatches()) {
      const pid = entry.batch.productId;
      const existing = map.get(pid) ?? {
        productId: pid,
        name: entry.product?.name ?? pid,
        unit: entry.product?.unit ?? '',
        received: 0,
        allocated: 0,
        dispatched: 0,
        available: 0,
        batches: 0
      };
      existing.received += entry.metrics.receivedQty;
      existing.allocated += entry.metrics.allocatedQty;
      existing.dispatched += entry.metrics.dispatchedQty;
      existing.available += entry.metrics.isInvariantValid ? entry.metrics.availableQty : 0;
      existing.batches += 1;
      map.set(pid, existing);
    }
    return Array.from(map.values());
  });

  readonly filteredBatches = computed<readonly EnrichedInventoryBatch[]>(() => {
    this.filterTick();
    const raw = this.filterForm.getRawValue();
    const q = raw.search.trim().toLowerCase();

    let list = this.store.enrichedBatches().slice();

    if (q) {
      list = list.filter(
        (e) =>
          e.batch.id.toLowerCase().includes(q) ||
          e.batch.productId.toLowerCase().includes(q) ||
          (e.product?.name.toLowerCase().includes(q) ?? false) ||
          (e.product?.sku.toLowerCase().includes(q) ?? false) ||
          (e.warehouse?.name.toLowerCase().includes(q) ?? false)
      );
    }
    if (raw.productId) {
      list = list.filter((e) => e.batch.productId === raw.productId);
    }
    if (raw.status !== 'ALL') {
      list = list.filter((e) => e.batch.status === raw.status);
    }
    if (raw.expiry === 'EXPIRING') {
      list = list.filter(
        (e) =>
          e.expiryAsOf.alertLevel === 'EXPIRED' ||
          e.expiryAsOf.alertLevel === 'CRITICAL' ||
          e.expiryAsOf.alertLevel === 'WARNING'
      );
    } else if (raw.expiry === 'CRITICAL') {
      list = list.filter(
        (e) => e.expiryAsOf.alertLevel === 'EXPIRED' || e.expiryAsOf.alertLevel === 'CRITICAL'
      );
    } else if (raw.expiry === 'OK') {
      list = list.filter((e) => e.expiryAsOf.alertLevel === 'OK');
    }

    if (raw.availability === 'AVAILABLE_ONLY') {
      list = list.filter((e) => e.metrics.isInvariantValid && e.metrics.availableQty > 0);
    } else if (raw.availability === 'LOW_STOCK') {
      list = list.filter(
        (e) => e.metrics.isInvariantValid && e.metrics.availableQty > 0 && e.metrics.availableQty <= 20
      );
    } else if (raw.availability === 'ZERO') {
      list = list.filter((e) => e.metrics.availableQty === 0);
    }

    const field = this.sortField();
    const dir = this.sortDir() === 'asc' ? 1 : -1;
    return list.sort((a, b) => {
      if (field === 'availableQty' || field === 'receivedQty' || field === 'allocatedQty') {
        return (a.metrics[field] - b.metrics[field]) * dir;
      }
      return String(a.batch[field]).localeCompare(String(b.batch[field])) * dir;
    });
  });

  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.filteredBatches().length / this.pageSize))
  );

  readonly pagedBatches = computed(() => {
    const safePage = Math.min(this.page(), this.totalPages());
    const start = (safePage - 1) * this.pageSize;
    return this.filteredBatches().slice(start, start + this.pageSize);
  });

  readonly selectedBatch = computed<EnrichedInventoryBatch | null>(() => {
    const id = this.selectedBatchId();
    if (!id) {
      return null;
    }
    return this.store.enrichedBatches().find((e) => e.batch.id === id) ?? null;
  });

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const expiry = qp.get('expiry');
        const batchId = qp.get('batchId');
        const productId = qp.get('productId');

        this.filterForm.patchValue(
          {
            productId: productId ?? '',
            expiry:
              expiry === 'EXPIRING' || expiry === 'CRITICAL' || expiry === 'OK' ? expiry : 'ALL'
          },
          { emitEvent: false }
        );
        if (batchId) {
          this.selectedBatchId.set(batchId);
        }
        this.page.set(1);
        this.filterTick.update((n) => n + 1);
      });

    this.filterForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.page.set(1);
        this.filterTick.update((n) => n + 1);
      });
  }

  toggleSort(field: BatchSortField): void {
    if (this.sortField() === field) {
      this.sortDir.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      this.sortField.set(field);
      this.sortDir.set('asc');
    }
  }

  selectBatch(batchId: string): void {
    this.selectedBatchId.set(batchId);
  }

  resetFilters(): void {
    this.filterForm.setValue({
      search: '',
      productId: '',
      status: 'ALL',
      expiry: 'ALL',
      availability: 'ALL'
    });
    this.page.set(1);
  }

  getReleasableQty(alloc: OrderAllocation): number {
    const orderAllocs = this.store.allocations().filter((a) => a.orderId === alloc.orderId);
    const orderFuls = this.store.fulfillments().filter((f) => f.orderId === alloc.orderId);
    const sum = computeRemainingLedgerAllocation(alloc.orderItemId, orderAllocs, orderFuls);
    return sum.remainingByAllocationId.get(alloc.id) ?? 0;
  }

  async releaseAllocation(alloc: OrderAllocation, batchVersion: number): Promise<void> {
    const qty = this.getReleasableQty(alloc);
    const ok = await this.confirm.confirm({
      title: `Release Allocation ${alloc.id}`,
      message: `Release ${qty} un-dispatched unit(s) back to batch ${alloc.batchId} (v${batchVersion})?`,
      confirmLabel: 'Release Allocation',
      tone: 'warning'
    });
    if (ok) {
      await this.store.releaseAllocation({
        allocationId: alloc.id,
        expectedBatchVersion: batchVersion
      });
    }
  }

  async simulateConcurrentOnSelected(): Promise<void> {
    const sel = this.selectedBatch();
    if (!sel) {
      return;
    }
    await this.store.triggerConcurrentInventoryEvent({
      batchId: sel.batch.id,
      deductQty: Math.min(10, sel.metrics.availableQty)
    });
  }
}
