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
import { ActivatedRoute, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import {
  computeRemainingLedgerAllocation,
  resolveFulfillmentItemSource,
  validateNewDispatchForLine
} from '../../../core/domain';
import {
  FulfillmentItemInput,
  OrderLineProgress
} from '../../../core/models';
import { ConfirmService } from '../../../core/state/confirm.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';

interface DispatchableCommitmentRow {
  readonly key: string;
  readonly orderItemId: string;
  readonly productId: string;
  readonly source: 'LEDGER_ALLOCATION' | 'LEGACY_ALLOCATION';
  readonly allocationId: string | null;
  readonly batchId: string | null;
  readonly substitutionId: string | null;
  readonly maxQty: number;
  readonly label: string;
}

@Component({
  selector: 'ff-fulfillment-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent
  ],
  templateUrl: './fulfillment-page.component.html',
  styleUrl: './fulfillment-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class FulfillmentPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  private readonly route = inject(ActivatedRoute);
  private readonly confirm = inject(ConfirmService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly controlSubs = new Map<string, Subscription>();

  readonly selectedOrderId = signal<string>('');
  readonly showCompleted = signal<boolean>(false);
  readonly pendingRetryOperationId = signal<string | null>(null);
  readonly inputTick = signal(0);

  readonly dispatchForm = new FormRecord<FormControl<number | null>>({});

  readonly queueOrders = computed(() =>
    this.store
      .orders()
      .filter((o) => {
        if (o.status === 'FULFILLED') {
          return this.showCompleted();
        }
        return (
          o.status === 'ALLOCATED' ||
          o.status === 'PARTIALLY_ALLOCATED' ||
          o.status === 'PARTIALLY_FULFILLED' ||
          o.status === 'APPROVED'
        );
      })
      .slice()
      .sort((a, b) => a.requestedDeliveryDate.localeCompare(b.requestedDeliveryDate))
  );

  readonly selectedDetails = computed(() => {
    const id = this.selectedOrderId();
    return id ? this.store.getOrderDetailsView(id) : null;
  });

  readonly hasLegacyCommitments = computed(
    () => this.selectedDetails()?.lineProgress.some((lp) => lp.hasLegacyUnknownProvenance) ?? false
  );

  readonly hasIntegrityBlock = computed(
    () =>
      this.selectedDetails()?.lineProgress.some((lp) => lp.hasIntegrityIssues || lp.isOverFulfilled) ??
      false
  );

  readonly dispatchableRows = computed<readonly DispatchableCommitmentRow[]>(() => {
    const d = this.selectedDetails();
    if (!d) {
      return [];
    }
    const rows: DispatchableCommitmentRow[] = [];

    for (const lp of d.lineProgress) {
      if (lp.hasIntegrityIssues || lp.isOverFulfilled || lp.remainingQty <= 0) {
        continue;
      }

      const ledgerSummary = computeRemainingLedgerAllocation(
        lp.orderItemId,
        d.allocations,
        d.fulfillments
      );
      const itemAllocs = d.allocations.filter((a) => a.orderItemId === lp.orderItemId);

      for (const alloc of itemAllocs) {
        const rem = Math.min(
          lp.dispatchableLedgerQty,
          ledgerSummary.remainingByAllocationId.get(alloc.id) ?? 0
        );
        if (rem > 0) {
          rows.push({
            key: `LEDGER:${alloc.id}`,
            orderItemId: lp.orderItemId,
            productId: alloc.productId,
            source: 'LEDGER_ALLOCATION',
            allocationId: alloc.id,
            batchId: alloc.batchId,
            substitutionId: alloc.substitutionId,
            maxQty: rem,
            label: `Ledger ${alloc.id} · Batch ${alloc.batchId}`
          });
        }
      }

      if (lp.dispatchableLegacyQty > 0) {
        rows.push({
          key: `LEGACY:${lp.orderItemId}`,
          orderItemId: lp.orderItemId,
          productId: lp.effectiveProductId,
          source: 'LEGACY_ALLOCATION',
          allocationId: null,
          batchId: null,
          substitutionId: lp.activeSubstitutionId,
          maxQty: lp.dispatchableLegacyQty,
          label: 'Legacy allocation — batch provenance unknown'
        });
      }
    }

    return rows;
  });

  readonly plannedShipmentItems = computed<readonly FulfillmentItemInput[]>(() => {
    this.inputTick();
    const items: FulfillmentItemInput[] = [];
    for (const row of this.dispatchableRows()) {
      const val = Number(this.dispatchForm.get(row.key)?.value ?? 0);
      if (Number.isFinite(val) && val > 0) {
        const expectedBatchVersion =
          row.source === 'LEDGER_ALLOCATION' && row.batchId
            ? this.store.batchById().get(row.batchId)?.version
            : undefined;
        items.push({
          orderItemId: row.orderItemId,
          quantity: val,
          source: row.source,
          allocationId: row.allocationId,
          batchId: row.batchId,
          substitutionId: row.substitutionId,
          expectedBatchVersion
        });
      }
    }
    return items;
  });

  readonly shipmentValidation = computed(() => {
    const d = this.selectedDetails();
    const planned = this.plannedShipmentItems();
    if (!d || planned.length === 0) {
      return { valid: false, errors: [] as string[] };
    }

    const errors: string[] = [];
    const progressById = new Map<string, OrderLineProgress>(
      d.lineProgress.map((lp) => [lp.orderItemId, lp])
    );
    const rowByKey = new Map(this.dispatchableRows().map((r) => [r.key, r]));
    const totalByLine = new Map<string, number>();

    for (const item of planned) {
      const lp = progressById.get(item.orderItemId);
      if (!lp) {
        continue;
      }
      const guard = validateNewDispatchForLine(lp, item.source, item.quantity);
      if (!guard.allowed && guard.reason) {
        errors.push(guard.reason);
      }

      const key =
        item.source === 'LEDGER_ALLOCATION'
          ? `LEDGER:${item.allocationId}`
          : `LEGACY:${item.orderItemId}`;
      const row = rowByKey.get(key);
      if (row && item.quantity > row.maxQty) {
        errors.push(`Dispatch ${item.quantity} exceeds commitment balance (${row.maxQty}) on ${row.label}.`);
      }

      const nextLineTotal = (totalByLine.get(item.orderItemId) ?? 0) + item.quantity;
      totalByLine.set(item.orderItemId, nextLineTotal);
      if (nextLineTotal > lp.remainingQty) {
        errors.push(
          `Combined shipment qty (${nextLineTotal}) exceeds remaining unfulfilled qty (${lp.remainingQty}) on line ${item.orderItemId}.`
        );
      }
    }

    return { valid: errors.length === 0, errors };
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      for (const sub of this.controlSubs.values()) {
        sub.unsubscribe();
      }
      this.controlSubs.clear();
    });

    effect(() => {
      const rows = this.dispatchableRows();
      const targetKeys = new Set(rows.map((r) => r.key));
      for (const existing of Object.keys(this.dispatchForm.controls)) {
        if (!targetKeys.has(existing)) {
          this.controlSubs.get(existing)?.unsubscribe();
          this.controlSubs.delete(existing);
          this.dispatchForm.removeControl(existing);
        }
      }
      for (const row of rows) {
        if (!this.dispatchForm.get(row.key)) {
          const ctrl = new FormControl<number | null>(null);
          const sub = ctrl.valueChanges.subscribe(() => {
            this.pendingRetryOperationId.set(null);
            this.inputTick.update((v) => v + 1);
          });
          this.controlSubs.set(row.key, sub);
          this.dispatchForm.addControl(row.key, ctrl);
        }
      }
    });
  }

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const orderParam = qp.get('orderId');
        if (orderParam) {
          this.selectedOrderId.set(orderParam);
          this.clearInputs();
        } else if (!this.selectedOrderId()) {
          const first =
            this.queueOrders().find(
              (o) => o.status === 'PARTIALLY_FULFILLED' || o.status === 'ALLOCATED'
            ) ?? this.queueOrders()[0];
          if (first) {
            this.selectedOrderId.set(first.id);
          }
        }
      });
  }

  selectOrder(orderId: string): void {
    this.selectedOrderId.set(orderId);
    this.clearInputs();
  }

  clearInputs(): void {
    Object.values(this.dispatchForm.controls).forEach((c) => c.setValue(null, { emitEvent: false }));
    this.pendingRetryOperationId.set(null);
    this.inputTick.update((v) => v + 1);
  }

  fillAllDispatchable(): void {
    for (const row of this.dispatchableRows()) {
      this.dispatchForm.get(row.key)?.setValue(row.maxQty, { emitEvent: false });
    }
    this.inputTick.update((v) => v + 1);
  }

  getProductName(productId: string): string {
    return this.store.productById().get(productId)?.name ?? productId;
  }

  getProductUnit(productId: string): string {
    return this.store.productById().get(productId)?.unit ?? '';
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

  async submitShipment(): Promise<void> {
    const d = this.selectedDetails();
    const items = this.plannedShipmentItems();
    if (!d || items.length === 0 || !this.shipmentValidation().valid) {
      return;
    }

    const totalUnits = items.reduce((s, i) => s + i.quantity, 0);
    const hasLegacy = items.some((i) => i.source === 'LEGACY_ALLOCATION');
    const approved = await this.confirm.confirm({
      title: `Dispatch Shipment for ${d.order.id}`,
      message:
        `Dispatch ${totalUnits} unit(s) across ${items.length} commitment(s)?\n` +
        (hasLegacy
          ? 'Note: Legacy items will be recorded with batchId=null without mutating arbitrary inventory batches.'
          : 'Ledger items will atomically move batch allocatedQty -> dispatchedQty.'),
      confirmLabel: 'Confirm Dispatch',
      tone: 'primary'
    });
    if (!approved) {
      return;
    }

    const opId = this.pendingRetryOperationId() ?? this.store.generateOperationId('FUL');
    this.pendingRetryOperationId.set(opId);

    const res = await this.store.createFulfillment(
      { orderId: d.order.id, items, expectedOrderVersion: d.order.version },
      opId
    );
    if (res.ok) {
      this.clearInputs();
    } else if (res.error.code === 'VERSION_CONFLICT') {
      this.pendingRetryOperationId.set(null);
    }
  }
}
