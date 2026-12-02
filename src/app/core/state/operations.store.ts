import { isPlatformBrowser } from '@angular/common';
import {
  computed,
  Inject,
  inject,
  Injectable,
  PLATFORM_ID,
  signal
} from '@angular/core';
import { Observable, Subject, switchMap } from 'rxjs';
import { FRESHFLOW_API, FreshFlowSnapshot } from '../api/freshflow-api.contract';
import { MockFreshFlowApiService } from '../api/mock-freshflow-api.service';
import { buildPristineRuntimeDataset } from '../api/mock-freshflow-store';
import {
  buildDashboardSummary,
  calculateBatchMetrics,
  calculateOrderLineSubtotalChecked,
  comparePriceSnapshot,
  deriveAllOrderLineProgress,
  evaluateBatchExpiryAsOf,
  evaluateCustomerCreditExposure,
  evaluateSubstitution
} from '../domain';
import {
  AllocationCommand,
  AllocationResult,
  ApiError,
  ApiResult,
  BatchExpiryStatus,
  BatchInventoryMetrics,
  CreateFulfillmentCommand,
  CreditExposureSummary,
  Customer,
  DashboardSummary,
  FreshFlowRuntimeDataset,
  Fulfillment,
  InventoryBatch,
  MultiBatchAllocationCommand,
  MultiBatchAllocationResult,
  OperationalEventLogEntry,
  Order,
  OrderAllocation,
  OrderDetails,
  OrderFilter,
  OrderLineProgress,
  PricingAgreement,
  Product,
  Promotion,
  ReleaseAllocationCommand,
  ReleaseAllocationResult,
  ResolveOrderLineCommand,
  ReviewOrderCommand,
  RuntimeSimulationState,
  SimulatePriceChangeCommand,
  SubstitutionCommand,
  SubstitutionEvaluation,
  SubstitutionRequest,
  Supplier,
  TriggerConcurrentEventCommand,
  UpdateSubstitutionStatusCommand,
  Warehouse
} from '../models';
import { ClockService } from '../services/clock.service';
import { ToastService } from './toast.service';

export type AsyncMutationPhase = 'idle' | 'pending' | 'success' | 'error' | 'conflict';

export interface MutationFeedback {
  readonly phase: AsyncMutationPhase;
  readonly actionLabel: string;
  readonly error: ApiError | null;
  readonly conflictBatch: InventoryBatch | null;
  readonly operationId: string | null;
}

export interface EnrichedInventoryBatch {
  readonly batch: InventoryBatch;
  readonly product: Product | null;
  readonly warehouse: Warehouse | null;
  readonly supplier: Supplier | null;
  readonly metrics: BatchInventoryMetrics;
  readonly expiryAsOf: BatchExpiryStatus;
  readonly activeAllocations: readonly OrderAllocation[];
}

export interface OrderListRow {
  readonly order: Order;
  readonly customer: Customer | null;
  readonly lineSubtotal: number;
  readonly totalRequestedQty: number;
  readonly totalFulfilledQty: number;
  readonly totalRemainingQty: number;
  readonly totalLedgerAllocatedQty: number;
  readonly totalLegacyAllocatedQty: number;
  readonly hasIntegrityIssues: boolean;
  readonly isOverFulfilled: boolean;
  readonly pendingSubstitutionsCount: number;
  readonly creditExposure: CreditExposureSummary | null;
}

/**
 * Central Signals-first + RxJS application state facade.
 * - Components read reactive Signals and invoke typed facade commands; no component
 *   ever accesses or mutates the underlying mock store directly.
 * - All business metrics, progress, credit exposure, and alerts are derived from
 *   Phase 1 pure domain rules.
 * - Order filtering uses RxJS `switchMap` to cancel/ignore stale slower responses.
 * - Writes never show optimistic fake success; state refreshes only after API confirmation.
 */
@Injectable({ providedIn: 'root' })
export class OperationsStore {
  private readonly api = inject(FRESHFLOW_API);
  private readonly mockApiConcrete = inject(MockFreshFlowApiService, { optional: true });
  private readonly clock = inject(ClockService);
  private readonly toast = inject(ToastService);
  private readonly isBrowser: boolean;

  private opCounter = 1;
  private readonly activeOperations = new Set<string>();

  // Authoritative reactive entity signals (seeded deterministically for SSR parity)
  private readonly customersSig = signal<readonly Customer[]>([]);
  private readonly productsSig = signal<readonly Product[]>([]);
  private readonly agreementsSig = signal<readonly PricingAgreement[]>([]);
  private readonly promotionsSig = signal<readonly Promotion[]>([]);
  private readonly batchesSig = signal<readonly InventoryBatch[]>([]);
  private readonly ordersSig = signal<readonly Order[]>([]);
  private readonly allocationsSig = signal<readonly OrderAllocation[]>([]);
  private readonly fulfillmentsSig = signal<readonly Fulfillment[]>([]);
  private readonly substitutionsSig = signal<readonly SubstitutionRequest[]>([]);
  private readonly warehousesSig = signal<readonly Warehouse[]>([]);
  private readonly suppliersSig = signal<readonly Supplier[]>([]);
  private readonly seedPreAllocatedIdsSig = signal<ReadonlySet<string>>(new Set());
  private readonly eventsSig = signal<readonly OperationalEventLogEntry[]>([]);
  private readonly simulationStateSig = signal<RuntimeSimulationState>({
    latencyEnabled: true,
    failNextWrite: false,
    staleSearchDelayEnabled: false,
    conflictBatchIds: ['B-001'],
    appliedConcurrentEvents: [],
    lastResetAt: null
  });

  // Async loading & mutation signals
  private readonly loadingSig = signal<boolean>(false);
  private readonly loadErrorSig = signal<ApiError | null>(null);
  private readonly initializedSig = signal<boolean>(false);
  private readonly mutationSig = signal<MutationFeedback>({
    phase: 'idle',
    actionLabel: '',
    error: null,
    conflictBatch: null,
    operationId: null
  });

  // Stale-response-safe filtered Orders query stream (RxJS switchMap — Scenario #9)
  private readonly orderQueryTrigger$ = new Subject<OrderFilter>();
  private readonly filteredOrdersSig = signal<readonly Order[]>([]);
  private readonly ordersSearchingSig = signal<boolean>(false);
  private readonly ordersSearchErrorSig = signal<ApiError | null>(null);
  private latestOrderQueryFilter: OrderFilter = {};

  // Public readonly state signals
  readonly customers = this.customersSig.asReadonly();
  readonly products = this.productsSig.asReadonly();
  readonly pricingAgreements = this.agreementsSig.asReadonly();
  readonly promotions = this.promotionsSig.asReadonly();
  readonly batches = this.batchesSig.asReadonly();
  readonly orders = this.ordersSig.asReadonly();
  readonly allocations = this.allocationsSig.asReadonly();
  readonly fulfillments = this.fulfillmentsSig.asReadonly();
  readonly substitutions = this.substitutionsSig.asReadonly();
  readonly warehouses = this.warehousesSig.asReadonly();
  readonly suppliers = this.suppliersSig.asReadonly();
  readonly seedPreAllocatedOrderIds = this.seedPreAllocatedIdsSig.asReadonly();
  readonly events = this.eventsSig.asReadonly();
  readonly simulationState = this.simulationStateSig.asReadonly();
  readonly loading = this.loadingSig.asReadonly();
  readonly loadError = this.loadErrorSig.asReadonly();
  readonly initialized = this.initializedSig.asReadonly();
  readonly mutation = this.mutationSig.asReadonly();
  readonly filteredOrders = this.filteredOrdersSig.asReadonly();
  readonly ordersSearching = this.ordersSearchingSig.asReadonly();
  readonly ordersSearchError = this.ordersSearchErrorSig.asReadonly();

  // Derived lookups
  readonly customerById = computed(
    () => new Map(this.customersSig().map((c) => [c.id, c]))
  );
  readonly productById = computed(
    () => new Map(this.productsSig().map((p) => [p.id, p]))
  );
  readonly warehouseById = computed(
    () => new Map(this.warehousesSig().map((w) => [w.id, w]))
  );
  readonly supplierById = computed(
    () => new Map(this.suppliersSig().map((s) => [s.id, s]))
  );
  readonly batchById = computed(
    () => new Map(this.batchesSig().map((b) => [b.id, b]))
  );
  readonly orderById = computed(
    () => new Map(this.ordersSig().map((o) => [o.id, o]))
  );

  readonly runtimeDataset = computed<FreshFlowRuntimeDataset>(() => ({
    meta: {
      datasetVersion: '1.0.0',
      currency: this.clock.currency,
      timezone: this.clock.timezone,
      asOf: this.clock.nowIso(),
      notes: ''
    },
    customers: this.customersSig(),
    products: this.productsSig(),
    pricingAgreements: this.agreementsSig(),
    promotions: this.promotionsSig(),
    inventoryBatches: this.batchesSig(),
    orders: this.ordersSig(),
    allocations: this.allocationsSig(),
    fulfillments: this.fulfillmentsSig(),
    substitutionRequests: this.substitutionsSig(),
    warehouses: this.warehousesSig(),
    suppliers: this.suppliersSig(),
    simulation: {
      latencyMs: { readMin: 250, readMax: 900, writeMin: 500, writeMax: 1400 },
      enableVersionConflicts: true,
      enableRandomFailures: false,
      conflictBatchIds: this.simulationStateSig().conflictBatchIds,
      serverEvents: this.simulationStateSig().appliedConcurrentEvents
    }
  }));

  readonly dashboardSummary = computed<DashboardSummary>(() =>
    buildDashboardSummary(
      this.runtimeDataset(),
      this.clock.todayDate(),
      this.seedPreAllocatedIdsSig()
    )
  );

  readonly enrichedBatches = computed<readonly EnrichedInventoryBatch[]>(() => {
    const asOf = this.clock.todayDate();
    const products = this.productById();
    const warehouses = this.warehouseById();
    const suppliers = this.supplierById();
    const allocs = this.allocationsSig();

    return this.batchesSig().map((batch) => ({
      batch,
      product: products.get(batch.productId) ?? null,
      warehouse: warehouses.get(batch.warehouseId) ?? null,
      supplier: suppliers.get(batch.supplierId) ?? null,
      metrics: calculateBatchMetrics(batch),
      expiryAsOf: evaluateBatchExpiryAsOf(batch, asOf),
      activeAllocations: allocs.filter((a) => a.batchId === batch.id)
    }));
  });

  readonly customerCreditMap = computed<ReadonlyMap<string, CreditExposureSummary>>(() => {
    const orders = this.ordersSig();
    const map = new Map<string, CreditExposureSummary>();
    for (const customer of this.customersSig()) {
      const custOrders = orders.filter((o) => o.customerId === customer.id);
      map.set(customer.id, evaluateCustomerCreditExposure(customer, custOrders));
    }
    return map;
  });

  readonly orderRows = computed<readonly OrderListRow[]>(() =>
    this.buildOrderRows(this.ordersSig())
  );

  readonly filteredOrderRows = computed<readonly OrderListRow[]>(() =>
    this.buildOrderRows(this.filteredOrdersSig())
  );

  readonly substitutionEvaluations = computed<readonly SubstitutionEvaluation[]>(() => {
    const orders = this.orderById();
    const products = this.productById();
    const results: SubstitutionEvaluation[] = [];

    for (const sub of this.substitutionsSig()) {
      const order = orders.get(sub.orderId);
      const item = order?.items.find((i) => i.id === sub.orderItemId);
      const reqProd = products.get(sub.requestedProductId);
      const propProd = products.get(sub.proposedProductId);
      if (!item || !reqProd || !propProd) {
        continue;
      }
      results.push(evaluateSubstitution(sub, item, reqProd, propProd));
    }
    return results;
  });

  readonly totalAvailableInventoryUnits = computed(() =>
    this.enrichedBatches().reduce(
      (sum, entry) => sum + (entry.metrics.isInvariantValid ? entry.metrics.availableQty : 0),
      0
    )
  );

  readonly lowStockBatchesCount = computed(
    () =>
      this.enrichedBatches().filter(
        (entry) =>
          entry.metrics.isInvariantValid &&
          entry.batch.status === 'AVAILABLE' &&
          entry.metrics.availableQty > 0 &&
          entry.metrics.availableQty <= 20
      ).length
  );

  readonly ordersOnHoldCount = computed(
    () => this.ordersSig().filter((o) => o.status === 'ON_HOLD').length
  );

  readonly partiallyAllocatedOrdersCount = computed(
    () => this.ordersSig().filter((o) => o.status === 'PARTIALLY_ALLOCATED').length
  );

  readonly totalOpenOrdersCount = computed(
    () => this.ordersSig().filter((o) => o.status !== 'FULFILLED').length
  );

  constructor(@Inject(PLATFORM_ID) platformId: object) {
    this.isBrowser = isPlatformBrowser(platformId);
    this.bootstrapDeterministicInitialState();
    this.setupOrderSearchStream();
  }

  /**
   * Seeds reactive signals synchronously from pristine seed clone so SSR and initial
   * browser hydration match deterministically without hydration mismatches.
   */
  private bootstrapDeterministicInitialState(): void {
    const { dataset, seedPreAllocatedOrderIds } = buildPristineRuntimeDataset();
    this.customersSig.set(dataset.customers);
    this.productsSig.set(dataset.products);
    this.agreementsSig.set(dataset.pricingAgreements);
    this.promotionsSig.set(dataset.promotions);
    this.batchesSig.set(dataset.inventoryBatches);
    this.ordersSig.set(dataset.orders);
    this.filteredOrdersSig.set(dataset.orders);
    this.allocationsSig.set(dataset.allocations);
    this.fulfillmentsSig.set(dataset.fulfillments);
    this.substitutionsSig.set(dataset.substitutionRequests);
    this.warehousesSig.set(dataset.warehouses);
    this.suppliersSig.set(dataset.suppliers);
    this.seedPreAllocatedIdsSig.set(new Set(seedPreAllocatedOrderIds));
  }

  private setupOrderSearchStream(): void {
    this.orderQueryTrigger$
      .pipe(
        switchMap((filter): Observable<ApiResult<Order[]>> => {
          this.latestOrderQueryFilter = filter;
          this.ordersSearchingSig.set(true);
          this.ordersSearchErrorSig.set(null);
          return new Observable<ApiResult<Order[]>>((subscriber) => {
            let cancelled = false;
            this.api.getOrders(filter).then(
              (result) => {
                if (!cancelled) {
                  subscriber.next(result);
                  subscriber.complete();
                }
              },
              (err) => {
                if (!cancelled) {
                  subscriber.next({
                    ok: false,
                    error: {
                      code: 'NETWORK',
                      message: err instanceof Error ? err.message : 'Failed to load orders.'
                    }
                  });
                  subscriber.complete();
                }
              }
            );
            return () => {
              cancelled = true;
            };
          });
        })
      )
      .subscribe((result) => {
        this.ordersSearchingSig.set(false);
        if (result.ok) {
          this.filteredOrdersSig.set(result.data);
          this.ordersSearchErrorSig.set(null);
        } else {
          this.ordersSearchErrorSig.set(result.error);
        }
      });
  }

  private buildOrderRows(orders: readonly Order[]): readonly OrderListRow[] {
    const customers = this.customerById();
    const allOrders = this.ordersSig();
    const allAllocs = this.allocationsSig();
    const allFuls = this.fulfillmentsSig();
    const allSubs = this.substitutionsSig();
    const preAllocIds = this.seedPreAllocatedIdsSig();

    return orders.map((order) => {
      const customer = customers.get(order.customerId) ?? null;
      const orderAllocs = allAllocs.filter((a) => a.orderId === order.id);
      const orderFuls = allFuls.filter((f) => f.orderId === order.id);
      const orderSubs = allSubs.filter((s) => s.orderId === order.id);
      const progress = deriveAllOrderLineProgress(
        order,
        orderAllocs,
        orderFuls,
        orderSubs,
        preAllocIds
      );
      const subtotalCheck = calculateOrderLineSubtotalChecked(order.items);
      const creditExposure = customer
        ? evaluateCustomerCreditExposure(
            customer,
            allOrders.filter((o) => o.customerId === customer.id),
            order
          )
        : null;

      return {
        order,
        customer,
        lineSubtotal: subtotalCheck.valid ? subtotalCheck.subtotal : 0,
        totalRequestedQty: progress.reduce((s, p) => s + p.requestedQty, 0),
        totalFulfilledQty: progress.reduce((s, p) => s + p.fulfilledQty, 0),
        totalRemainingQty: progress.reduce((s, p) => s + p.remainingQty, 0),
        totalLedgerAllocatedQty: progress.reduce((s, p) => s + p.ledgerAllocatedQty, 0),
        totalLegacyAllocatedQty: progress.reduce((s, p) => s + p.legacyAllocatedQty, 0),
        hasIntegrityIssues: progress.some((p) => p.hasIntegrityIssues),
        isOverFulfilled: progress.some((p) => p.isOverFulfilled),
        pendingSubstitutionsCount: orderSubs.filter(
          (s) => s.status === 'PENDING_CUSTOMER_APPROVAL'
        ).length,
        creditExposure
      };
    });
  }

  /**
   * Computes full OrderDetails reactively from authoritative store signals.
   */
  getOrderDetailsView(orderId: string): OrderDetails | null {
    const order = this.orderById().get(orderId);
    if (!order) {
      return null;
    }
    const customer = this.customerById().get(order.customerId);
    if (!customer) {
      return null;
    }

    const customerOrders = this.ordersSig().filter((o) => o.customerId === customer.id);
    const creditExposure = evaluateCustomerCreditExposure(customer, customerOrders, order);
    const subtotalCheck = calculateOrderLineSubtotalChecked(order.items);
    const products = this.productById();
    const agreements = this.agreementsSig();
    const promotions = this.promotionsSig();
    const asOfDate = this.clock.todayDate();

    const priceComparisons = order.items
      .map((item) => {
        const product = products.get(item.productId);
        return product
          ? comparePriceSnapshot(item, product, customer, agreements, promotions, asOfDate)
          : null;
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);

    const allocations = this.allocationsSig().filter((a) => a.orderId === order.id);
    const fulfillments = this.fulfillmentsSig().filter((f) => f.orderId === order.id);
    const substitutions = this.substitutionsSig().filter((s) => s.orderId === order.id);
    const lineProgress = deriveAllOrderLineProgress(
      order,
      allocations,
      fulfillments,
      substitutions,
      this.seedPreAllocatedIdsSig()
    );

    return {
      order,
      customer,
      lineSubtotal: subtotalCheck.valid ? subtotalCheck.subtotal : 0,
      creditExposure,
      priceComparisons,
      lineProgress,
      allocations,
      fulfillments,
      substitutions
    };
  }

  getOrderLineProgress(orderId: string): readonly OrderLineProgress[] {
    const order = this.orderById().get(orderId);
    if (!order) {
      return [];
    }
    return deriveAllOrderLineProgress(
      order,
      this.allocationsSig().filter((a) => a.orderId === order.id),
      this.fulfillmentsSig().filter((f) => f.orderId === order.id),
      this.substitutionsSig().filter((s) => s.orderId === order.id),
      this.seedPreAllocatedIdsSig()
    );
  }

  /**
   * Browser post-hydration initialization: reconciles any localStorage-persisted
   * mock API state and loads the authoritative snapshot asynchronously.
   */
  async hydrateInBrowserAndRefresh(): Promise<void> {
    if (!this.isBrowser) {
      return;
    }
    this.mockApiConcrete?.syncBrowserStorage();
    await this.refreshAll();
  }

  async refreshAll(): Promise<boolean> {
    this.loadingSig.set(true);
    this.loadErrorSig.set(null);

    const result = await this.api.getSnapshot();
    this.loadingSig.set(false);

    if (!result.ok) {
      this.loadErrorSig.set(result.error);
      return false;
    }

    this.applySnapshot(result.data);
    this.initializedSig.set(true);
    return true;
  }

  private applySnapshot(snapshot: FreshFlowSnapshot): void {
    this.customersSig.set(snapshot.customers);
    this.productsSig.set(snapshot.products);
    this.agreementsSig.set(snapshot.pricingAgreements);
    this.promotionsSig.set(snapshot.promotions);
    this.batchesSig.set(snapshot.inventoryBatches);
    this.ordersSig.set(snapshot.orders);
    this.allocationsSig.set(snapshot.allocations);
    this.fulfillmentsSig.set(snapshot.fulfillments);
    this.substitutionsSig.set(snapshot.substitutionRequests);
    this.warehousesSig.set(snapshot.warehouses);
    this.suppliersSig.set(snapshot.suppliers);
    this.seedPreAllocatedIdsSig.set(new Set(snapshot.seedPreAllocatedOrderIds));
    this.eventsSig.set(snapshot.events);
    this.simulationStateSig.set(snapshot.simulationState);

    // Keep filteredOrders synchronized if no active search filter is set
    if (
      !this.latestOrderQueryFilter.search &&
      (!this.latestOrderQueryFilter.status || this.latestOrderQueryFilter.status === 'ALL') &&
      !this.latestOrderQueryFilter.customerId &&
      !this.latestOrderQueryFilter.alertType
    ) {
      this.filteredOrdersSig.set(snapshot.orders);
    } else {
      this.searchOrders(this.latestOrderQueryFilter);
    }
  }

  searchOrders(filter: OrderFilter): void {
    this.orderQueryTrigger$.next(filter);
  }

  generateOperationId(prefix: string): string {
    this.opCounter += 1;
    return `${prefix}-${Date.now()}-${this.opCounter}`;
  }

  clearMutationFeedback(): void {
    this.mutationSig.set({
      phase: 'idle',
      actionLabel: '',
      error: null,
      conflictBatch: null,
      operationId: null
    });
  }

  private async runWrite<T>(
    dedupeKey: string,
    actionLabel: string,
    operationId: string,
    executor: () => Promise<ApiResult<T>>,
    successToast: (data: T) => { title: string; detail?: string }
  ): Promise<ApiResult<T>> {
    if (this.activeOperations.has(dedupeKey)) {
      return {
        ok: false,
        error: {
          code: 'VALIDATION',
          message: `Operation "${actionLabel}" is already in progress. Please wait for confirmation.`
        }
      };
    }

    this.activeOperations.add(dedupeKey);
    this.mutationSig.set({
      phase: 'pending',
      actionLabel,
      error: null,
      conflictBatch: null,
      operationId
    });

    try {
      const result = await executor();
      if (result.ok) {
        await this.refreshAll();
        this.mutationSig.set({
          phase: 'success',
          actionLabel,
          error: null,
          conflictBatch: null,
          operationId
        });
        const msg = successToast(result.data);
        this.toast.success(msg.title, msg.detail);
      } else if (result.error.code === 'VERSION_CONFLICT') {
        const details = result.error.details as { currentBatch?: InventoryBatch } | undefined;
        this.mutationSig.set({
          phase: 'conflict',
          actionLabel,
          error: result.error,
          conflictBatch: details?.currentBatch ?? null,
          operationId
        });
        this.toast.conflict('Version Conflict Detected', result.error.message);
      } else {
        this.mutationSig.set({
          phase: 'error',
          actionLabel,
          error: result.error,
          conflictBatch: null,
          operationId
        });
        this.toast.error(`${actionLabel} Failed (${result.error.code})`, result.error.message);
      }
      return result;
    } finally {
      this.activeOperations.delete(dedupeKey);
    }
  }

  // ==================== WORKFLOW COMMANDS ====================

  async reviewOrder(command: Omit<ReviewOrderCommand, 'operationId'>, operationId?: string): Promise<ApiResult<Order>> {
    const opId = operationId ?? this.generateOperationId('REV');
    return this.runWrite(
      `review:${command.orderId}`,
      'Order Review',
      opId,
      () => this.api.reviewOrder({ ...command, operationId: opId }),
      (order) => ({
        title: `Order ${order.id} updated`,
        detail: `Status is now ${order.status.replace(/_/g, ' ')}.`
      })
    );
  }

  async allocateSingle(
    command: Omit<AllocationCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<AllocationResult>> {
    const opId = operationId ?? this.generateOperationId('ALLOC');
    return this.runWrite(
      `alloc:${command.orderId}:${command.orderItemId}:${command.batchId}`,
      'Inventory Allocation',
      opId,
      () => this.api.allocate({ ...command, operationId: opId }),
      (res) => ({
        title: `Allocated ${res.allocatedQuantity} from ${res.batchId}`,
        detail: `Batch v${res.newBatchVersion} (${res.batchAvailableQuantity} left). Order status: ${res.orderStatus.replace(/_/g, ' ')}.`
      })
    );
  }

  async allocateMultiple(
    command: Omit<MultiBatchAllocationCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<MultiBatchAllocationResult>> {
    const opId = operationId ?? this.generateOperationId('MALLOC');
    return this.runWrite(
      `malloc:${command.orderId}:${command.orderItemId}`,
      'Multi-Batch Allocation',
      opId,
      () => this.api.allocateMultiple({ ...command, operationId: opId }),
      (res) => ({
        title: `Allocated ${res.totalAllocatedQuantity} across ${res.allocations.length} batch(es)`,
        detail: `Order ${res.orderId} is now ${res.orderStatus.replace(/_/g, ' ')}.`
      })
    );
  }

  async releaseAllocation(
    command: Omit<ReleaseAllocationCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<ReleaseAllocationResult>> {
    const opId = operationId ?? this.generateOperationId('REL');
    return this.runWrite(
      `release:${command.allocationId}`,
      'Release Allocation',
      opId,
      () => this.api.releaseAllocation({ ...command, operationId: opId }),
      (res) => ({
        title: `Released ${res.releasedQuantity} back to ${res.batchId}`,
        detail: `Batch available stock is now ${res.batchAvailableQuantity} (v${res.newBatchVersion}).`
      })
    );
  }

  async createFulfillment(
    command: Omit<CreateFulfillmentCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<Fulfillment>> {
    const opId = operationId ?? this.generateOperationId('FUL');
    return this.runWrite(
      `fulfill:${command.orderId}`,
      'Dispatch Shipment',
      opId,
      () => this.api.createFulfillment({ ...command, operationId: opId }),
      (ful) => ({
        title: `Shipment #${ful.shipmentNo} dispatched (${ful.id})`,
        detail: `${ful.items.length} line item(s) recorded for ${ful.orderId}.`
      })
    );
  }

  async resolveOrderLine(
    command: Omit<ResolveOrderLineCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<Order>> {
    const opId = operationId ?? this.generateOperationId('RES');
    return this.runWrite(
      `resolve:${command.orderId}:${command.orderItemId}`,
      'Resolve Order Line',
      opId,
      () => this.api.resolveOrderLine({ ...command, operationId: opId }),
      (order) => ({
        title: `Line ${command.orderItemId} marked RESOLVED`,
        detail: `Order ${order.id} status is now ${order.status.replace(/_/g, ' ')}.`
      })
    );
  }

  async proposeSubstitution(
    command: Omit<SubstitutionCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<SubstitutionRequest>> {
    const opId = operationId ?? this.generateOperationId('SUBP');
    return this.runWrite(
      `sub-propose:${command.orderId}:${command.orderItemId}`,
      'Propose Substitution',
      opId,
      () => this.api.proposeSubstitution({ ...command, operationId: opId }),
      (sub) => ({
        title: `Substitution ${sub.id} created`,
        detail: `Awaiting explicit customer approval before replacement allocation.`
      })
    );
  }

  async updateSubstitutionStatus(
    command: Omit<UpdateSubstitutionStatusCommand, 'operationId'>,
    operationId?: string
  ): Promise<ApiResult<SubstitutionRequest>> {
    const opId = operationId ?? this.generateOperationId('SUBD');
    return this.runWrite(
      `sub-decide:${command.substitutionId}`,
      'Substitution Decision',
      opId,
      () => this.api.updateSubstitutionStatus({ ...command, operationId: opId }),
      (sub) => ({
        title: `Substitution ${sub.id} ${sub.status}`,
        detail:
          sub.status === 'APPROVED'
            ? 'Replacement stock is NOT allocated automatically — proceed to Allocation to assign eligible batches.'
            : 'Original product line remains active.'
      })
    );
  }

  // ==================== SIMULATION & RESET ====================

  setLatencyEnabled(enabled: boolean): void {
    this.api.setLatencyEnabled(enabled);
    this.simulationStateSig.update((s) => ({ ...s, latencyEnabled: enabled }));
  }

  setFailNextWrite(enabled: boolean): void {
    this.api.setFailNextWrite(enabled);
    this.simulationStateSig.update((s) => ({ ...s, failNextWrite: enabled }));
    if (enabled) {
      this.toast.warning(
        'Next Write Will Fail',
        'Deterministic NETWORK failure armed for the next write operation.'
      );
    }
  }

  setStaleSearchDelayEnabled(enabled: boolean): void {
    this.api.setStaleSearchDelayEnabled(enabled);
    this.simulationStateSig.update((s) => ({ ...s, staleSearchDelayEnabled: enabled }));
  }

  /**
   * Simulates a concurrent server-side batch update WITHOUT updating client-cached
   * batch versions, allowing operators to experience a genuine VERSION_CONFLICT.
   */
  async triggerConcurrentInventoryEvent(
    command?: TriggerConcurrentEventCommand
  ): Promise<ApiResult<InventoryBatch>> {
    const result = await this.api.triggerConcurrentInventoryEvent(command);
    if (result.ok) {
      const simState = await this.api.getSimulationState();
      if (simState.ok) {
        this.simulationStateSig.set(simState.data);
      }
      this.toast.warning(
        `Simulated Concurrent Event on ${result.data.id}`,
        `Server batch ${result.data.id} moved to v${result.data.version} (client view intentionally left stale until allocation attempt or refresh).`
      );
    } else {
      this.toast.error('Simulation Event Failed', result.error.message);
    }
    return result;
  }

  async simulateLivePriceChange(
    command: SimulatePriceChangeCommand
  ): Promise<ApiResult<{ targetId: string; newUnitPrice: number }>> {
    const result = await this.api.simulateLivePriceChange(command);
    if (result.ok) {
      await this.refreshAll();
      this.toast.info(
        'Live Price Simulated',
        `${command.targetId} updated to ${command.newUnitPrice} EGP. Historical order price snapshots remain unchanged.`
      );
    } else {
      this.toast.error('Price Simulation Failed', result.error.message);
    }
    return result;
  }

  async resetDataset(): Promise<ApiResult<void>> {
    this.loadingSig.set(true);
    const result = await this.api.reset();
    if (result.ok) {
      this.clearMutationFeedback();
      await this.refreshAll();
      this.toast.success(
        'Dataset Reset Complete',
        'In-memory store restored to pristine seed-data.json.'
      );
    } else {
      this.loadingSig.set(false);
      this.toast.error('Reset Failed', result.error.message);
    }
    return result;
  }
}
