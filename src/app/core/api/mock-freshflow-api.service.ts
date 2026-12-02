import { Injectable } from '@angular/core';
import {
  applyAllocationToBatch,
  applyLedgerDispatchToBatch,
  applyReleaseToBatch,
  buildDashboardSummary,
  calculateBatchMetrics,
  calculateOrderLineSubtotalChecked,
  canTransitionOrderStatus,
  canTransitionSubstitutionStatus,
  checkExpectedVersion,
  comparePriceSnapshot,
  computeRemainingLedgerAllocation,
  deriveAllOrderLineProgress,
  deriveOrderStatusAfterAllocationChange,
  deriveOrderStatusAfterFulfillmentOrResolution,
  evaluateBatchExpiryAsOf,
  evaluateCustomerCreditExposure,
  validateEligibleMultiBatchAllocationPlan,
  validateNewDispatchForLine,
  validateNewLedgerAllocationForLine,
  validateNonNegativeQuantity,
  validatePositiveQuantity,
  validateSingleBatchAllocationRequest
} from '../domain';
import {
  AllocationCommand,
  AllocationResult,
  ApiErrorCode,
  ApiResult,
  CreateFulfillmentCommand,
  Customer,
  CustomerDetails,
  DashboardSummary,
  FreshFlowRuntimeDataset,
  Fulfillment,
  FulfillmentItem,
  InventoryBatch,
  MultiBatchAllocationCommand,
  MultiBatchAllocationResult,
  Order,
  OrderAllocation,
  OrderDetails,
  OrderFilter,
  OrderStatus,
  PricingAgreement,
  Product,
  Promotion,
  ReleaseAllocationCommand,
  ReleaseAllocationResult,
  ResolveOrderLineCommand,
  ReviewOrderCommand,
  RuntimeSimulationState,
  ServerEvent,
  SimulatePriceChangeCommand,
  SubstitutionCommand,
  SubstitutionRequest,
  Supplier,
  TriggerConcurrentEventCommand,
  UpdateSubstitutionStatusCommand,
  Warehouse
} from '../models';
import { ClockService } from '../services/clock.service';
import { StorageService } from '../services/storage.service';
import { FreshFlowApi, FreshFlowSnapshot } from './freshflow-api.contract';
import { deepClone, MockFreshFlowStore } from './mock-freshflow-store';

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data };
}

function fail<T>(code: ApiErrorCode, message: string, details?: unknown): ApiResult<T> {
  return { ok: false, error: { code, message, details } };
}

function stablePayloadHash(action: string, payload: unknown): string {
  return `${action}:${JSON.stringify(payload)}`;
}

const ALLOCATABLE_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'APPROVED',
  'PARTIALLY_ALLOCATED',
  'ALLOCATED',
  'PARTIALLY_FULFILLED'
]);

const DISPATCHABLE_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'APPROVED',
  'PARTIALLY_ALLOCATED',
  'ALLOCATED',
  'PARTIALLY_FULFILLED'
]);

const RESOLVABLE_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'PARTIALLY_FULFILLED'
]);

/**
 * Authoritative mock backend service implementing `FreshFlowApi`.
 * - Enforces all Phase 1 domain rules server-side (never UI-only).
 * - Uses deterministic/configurable async latency.
 * - Enforces idempotency via `operationId` and payload fingerprinting.
 * - Checks optimistic concurrency (`checkExpectedVersion`) BEFORE business validation.
 * - Commits multi-entity writes atomically with zero partial mutation on failure.
 */
@Injectable({ providedIn: 'root' })
export class MockFreshFlowApiService implements FreshFlowApi {
  private readonly store: MockFreshFlowStore;
  private readCounter = 0;

  constructor(
    storage: StorageService,
    private readonly clock: ClockService
  ) {
    this.store = new MockFreshFlowStore(storage);
  }

  /**
   * Synchronizes browser-persisted state if running in the browser post-hydration.
   */
  syncBrowserStorage(): boolean {
    return this.store.tryHydrateFromStorage();
  }

  private async delay(kind: 'read' | 'write', customMs?: number): Promise<void> {
    if (!this.store.isLatencyEnabled()) {
      if (customMs && customMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, customMs));
      }
      return;
    }

    const cfg = this.store.getDatasetSnapshot().simulation.latencyMs;
    let ms: number;
    if (typeof customMs === 'number') {
      ms = customMs;
    } else if (kind === 'read') {
      // Deterministic bounded variation between readMin and readMax
      this.readCounter += 1;
      const span = Math.max(0, cfg.readMax - cfg.readMin);
      ms = cfg.readMin + ((this.readCounter * 137) % (span + 1));
    } else {
      this.readCounter += 1;
      const span = Math.max(0, cfg.writeMax - cfg.writeMin);
      ms = cfg.writeMin + ((this.readCounter * 193) % (span + 1));
    }

    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private checkIdempotency<T>(
    operationId: string | undefined,
    action: string,
    payload: unknown
  ): { readonly hit: true; readonly result: ApiResult<T> } | { readonly hit: false; readonly hash: string } {
    if (!operationId || operationId.trim().length === 0) {
      return {
        hit: true,
        result: fail<T>('VALIDATION', 'Every write operation requires a non-empty operationId.')
      };
    }

    const hash = stablePayloadHash(action, payload);
    const check = this.store.lookupIdempotency(operationId, hash);
    if (check.status === 'REPLAY') {
      return { hit: true, result: check.result as ApiResult<T> };
    }
    if (check.status === 'CONFLICT') {
      return {
        hit: true,
        result: fail<T>(
          'IDEMPOTENCY_CONFLICT',
          `Operation ID "${operationId}" was already used with a different command payload.`
        )
      };
    }
    return { hit: false, hash };
  }

  // ==================== READS ====================

  async getSnapshot(): Promise<ApiResult<FreshFlowSnapshot>> {
    await this.delay('read');
    const ds = this.store.getDatasetSnapshot();
    return ok({
      asOf: this.clock.nowIso(),
      currency: ds.meta.currency,
      timezone: ds.meta.timezone,
      customers: ds.customers,
      products: ds.products,
      pricingAgreements: ds.pricingAgreements,
      promotions: ds.promotions,
      inventoryBatches: ds.inventoryBatches,
      orders: ds.orders,
      allocations: ds.allocations,
      fulfillments: ds.fulfillments,
      substitutionRequests: ds.substitutionRequests,
      warehouses: ds.warehouses,
      suppliers: ds.suppliers,
      seedPreAllocatedOrderIds: Array.from(this.store.getSeedPreAllocatedOrderIds()),
      events: this.store.getEventsSnapshot(),
      simulationState: this.store.getSimulationState()
    });
  }

  async getDashboard(): Promise<ApiResult<DashboardSummary>> {
    await this.delay('read');
    const ds = this.store.getDatasetSnapshot();
    return ok(
      buildDashboardSummary(
        ds,
        this.clock.todayDate(),
        this.store.getSeedPreAllocatedOrderIds()
      )
    );
  }

  async getOrders(filter?: OrderFilter): Promise<ApiResult<Order[]>> {
    // When staleSearchDelayEnabled is on, shorter/earlier queries resolve slower so
    // Verification Scenario #9 (stale search response) is deterministically demonstrable.
    let customLatency: number | undefined;
    if (this.store.isStaleSearchDelayEnabled() && filter?.search) {
      customLatency = Math.max(120, 1200 - filter.search.trim().length * 180);
    }
    await this.delay('read', customLatency);

    const ds = this.store.getDatasetSnapshot();
    const customerById = new Map(ds.customers.map((c) => [c.id, c]));
    let orders = ds.orders.slice();

    if (filter?.status && filter.status !== 'ALL') {
      orders = orders.filter((o) => o.status === filter.status);
    }
    if (filter?.customerId) {
      orders = orders.filter((o) => o.customerId === filter.customerId);
    }
    if (filter?.alertType) {
      const summary = buildDashboardSummary(
        ds,
        this.clock.todayDate(),
        this.store.getSeedPreAllocatedOrderIds()
      );
      if (filter.alertType === 'PENDING_REVIEW') {
        const ids = new Set(summary.pendingReviewItems.map((i) => i.id));
        orders = orders.filter((o) => ids.has(o.id));
      } else if (filter.alertType === 'ALLOCATION_ISSUES') {
        const ids = new Set(summary.allocationIssueItems.map((i) => i.id));
        orders = orders.filter((o) => ids.has(o.id));
      } else if (filter.alertType === 'DISPATCH_QUEUE') {
        const ids = new Set(summary.dispatchQueueItems.map((i) => i.id));
        orders = orders.filter((o) => ids.has(o.id));
      } else if (filter.alertType === 'CREDIT_ALERTS') {
        const custIds = new Set(summary.creditAlertItems.map((i) => i.id));
        orders = orders.filter((o) => custIds.has(o.customerId));
      }
    }
    if (filter?.search && filter.search.trim().length > 0) {
      const q = filter.search.trim().toLowerCase();
      orders = orders.filter((o) => {
        const custName = customerById.get(o.customerId)?.name.toLowerCase() ?? '';
        return (
          o.id.toLowerCase().includes(q) ||
          o.customerId.toLowerCase().includes(q) ||
          custName.includes(q) ||
          o.status.toLowerCase().includes(q)
        );
      });
    }

    return ok(orders);
  }

  async getOrderById(id: string): Promise<ApiResult<OrderDetails>> {
    await this.delay('read');
    const ds = this.store.getDatasetSnapshot();
    const order = ds.orders.find((o) => o.id === id);
    if (!order) {
      return fail('NOT_FOUND', `Order "${id}" was not found.`);
    }
    const customer = ds.customers.find((c) => c.id === order.customerId);
    if (!customer) {
      return fail('DATA_INTEGRITY_ERROR', `Customer "${order.customerId}" for order "${id}" is missing.`);
    }

    const customerOrders = ds.orders.filter((o) => o.customerId === customer.id);
    const creditExposure = evaluateCustomerCreditExposure(customer, customerOrders, order);
    const subtotalCheck = calculateOrderLineSubtotalChecked(order.items);
    const productById = new Map(ds.products.map((p) => [p.id, p]));
    const asOfDate = this.clock.todayDate();

    const priceComparisons = order.items
      .map((item) => {
        const product = productById.get(item.productId);
        if (!product) {
          return null;
        }
        return comparePriceSnapshot(
          item,
          product,
          customer,
          ds.pricingAgreements,
          ds.promotions,
          asOfDate
        );
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const allocations = ds.allocations.filter((a) => a.orderId === order.id);
    const fulfillments = ds.fulfillments.filter((f) => f.orderId === order.id);
    const substitutions = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const lineProgress = deriveAllOrderLineProgress(
      order,
      allocations,
      fulfillments,
      substitutions,
      this.store.getSeedPreAllocatedOrderIds()
    );

    return ok({
      order,
      customer,
      lineSubtotal: subtotalCheck.valid ? subtotalCheck.subtotal : 0,
      creditExposure,
      priceComparisons,
      lineProgress,
      allocations,
      fulfillments,
      substitutions
    });
  }

  async getCustomers(): Promise<ApiResult<Customer[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().customers.slice());
  }

  async getCustomerById(id: string): Promise<ApiResult<CustomerDetails>> {
    await this.delay('read');
    const ds = this.store.getDatasetSnapshot();
    const customer = ds.customers.find((c) => c.id === id);
    if (!customer) {
      return fail('NOT_FOUND', `Customer "${id}" was not found.`);
    }
    const orders = ds.orders.filter((o) => o.customerId === customer.id);
    const creditExposure = evaluateCustomerCreditExposure(customer, orders);
    const pricingAgreements = ds.pricingAgreements.filter(
      (a) => a.customerId === customer.id
    );

    return ok({
      customer,
      creditExposure,
      pricingAgreements,
      orders
    });
  }

  async getProducts(): Promise<ApiResult<Product[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().products.slice());
  }

  async getPricingAgreements(): Promise<ApiResult<PricingAgreement[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().pricingAgreements.slice());
  }

  async getPromotions(): Promise<ApiResult<Promotion[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().promotions.slice());
  }

  async getInventory(): Promise<ApiResult<InventoryBatch[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().inventoryBatches.slice());
  }

  async getBatchesForProduct(productId: string): Promise<ApiResult<InventoryBatch[]>> {
    await this.delay('read');
    const batches = this.store
      .getDatasetSnapshot()
      .inventoryBatches.filter((b) => b.productId === productId);
    return ok(batches);
  }

  async getAllocations(): Promise<ApiResult<OrderAllocation[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().allocations.slice());
  }

  async getFulfillments(): Promise<ApiResult<Fulfillment[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().fulfillments.slice());
  }

  async getSubstitutions(): Promise<ApiResult<SubstitutionRequest[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().substitutionRequests.slice());
  }

  async getWarehouses(): Promise<ApiResult<Warehouse[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().warehouses.slice());
  }

  async getSuppliers(): Promise<ApiResult<Supplier[]>> {
    await this.delay('read');
    return ok(this.store.getDatasetSnapshot().suppliers.slice());
  }

  // ==================== WRITES (ATOMIC & IDEMPOTENT) ====================

  async reviewOrder(command: ReviewOrderCommand): Promise<ApiResult<Order>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: order review was not saved. Retry safely.');
    }

    const idem = this.checkIdempotency<Order>(command.operationId, 'reviewOrder', {
      orderId: command.orderId,
      action: command.action,
      expectedOrderVersion: command.expectedOrderVersion ?? null
    });
    if (idem.hit) {
      return idem.result;
    }

    const ds = this.store.getDatasetSnapshot();
    const orderIndex = ds.orders.findIndex((o) => o.id === command.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];

    if (command.expectedOrderVersion !== undefined) {
      const orderVersionCheck = checkExpectedVersion(
        order.id,
        command.expectedOrderVersion,
        order.version
      );
      if (!orderVersionCheck.ok) {
        return fail('VERSION_CONFLICT', orderVersionCheck.message, {
          orderId: order.id,
          expectedVersion: command.expectedOrderVersion,
          currentVersion: order.version,
          currentOrder: order
        });
      }
    }
    const customer = ds.customers.find((c) => c.id === order.customerId);
    if (!customer) {
      return fail('DATA_INTEGRITY_ERROR', `Customer "${order.customerId}" not found.`);
    }

    const customerOrders = ds.orders.filter((o) => o.customerId === customer.id);
    const credit = evaluateCustomerCreditExposure(customer, customerOrders, order);

    let targetStatus: OrderStatus;
    if (command.action === 'APPROVE') {
      if (order.status === 'ON_HOLD') {
        return fail(
          'ORDER_ON_HOLD',
          `Order ${order.id} is currently ON_HOLD. Use explicit hold release after verifying commercial conditions.`,
          { creditExposure: credit }
        );
      }
      targetStatus = 'APPROVED';
    } else if (command.action === 'RELEASE_HOLD') {
      if (order.status !== 'ON_HOLD') {
        return fail('VALIDATION', `Order ${order.id} is not ON_HOLD (current status: ${order.status}).`);
      }
      targetStatus = 'APPROVED';
    } else {
      targetStatus = 'ON_HOLD';
    }

    const transition = canTransitionOrderStatus(order.status, targetStatus);
    if (!transition.allowed) {
      return fail('VALIDATION', transition.reason ?? 'Invalid order status transition.');
    }

    if (targetStatus === 'APPROVED') {
      if (credit.hasIntegrityIssues) {
        return fail(
          'DATA_INTEGRITY_ERROR',
          `Cannot accept order ${order.id}: credit or pricing data integrity errors detected.`,
          { creditExposure: credit }
        );
      }
      if (credit.isAccountOnHold) {
        return fail(
          'ACCOUNT_ON_HOLD',
          `Customer account ${customer.name} (${customer.id}) is ON_HOLD. Order acceptance is blocked.`,
          { creditExposure: credit }
        );
      }
      if (credit.isCreditLimitExceeded) {
        return fail(
          'CREDIT_BLOCK',
          `Projected credit exposure (${credit.totalProjectedExposure} EGP) exceeds ${customer.name}'s credit limit (${customer.creditLimit} EGP).`,
          { creditExposure: credit }
        );
      }
    }

    const updatedOrder: Order = {
      ...order,
      status: targetStatus,
      version: order.version + 1
    };

    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = updatedOrder;
    const nextDataset: FreshFlowRuntimeDataset = { ...ds, orders: nextOrders };
    const result = ok(updatedOrder);

    this.store.commitAtomic({
      nextDataset,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'ORDER_REVIEWED',
        targetId: order.id,
        description: `Order ${order.id} transitioned ${order.status} -> ${targetStatus} (${command.action}).`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async allocate(command: AllocationCommand): Promise<ApiResult<AllocationResult>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: allocation was not committed. Stock is unchanged.');
    }

    const idem = this.checkIdempotency<AllocationResult>(command.operationId, 'allocate', {
      orderId: command.orderId,
      orderItemId: command.orderItemId,
      batchId: command.batchId,
      quantity: command.quantity,
      expectedBatchVersion: command.expectedBatchVersion,
      substitutionId: command.substitutionId ?? null
    });
    if (idem.hit) {
      return idem.result;
    }

    const ds = this.store.getDatasetSnapshot();
    const orderIndex = ds.orders.findIndex((o) => o.id === command.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];
    const customer = ds.customers.find((c) => c.id === order.customerId);
    if (!customer) {
      return fail('DATA_INTEGRITY_ERROR', `Customer "${order.customerId}" not found.`);
    }
    const orderItem = order.items.find((i) => i.id === command.orderItemId);
    if (!orderItem) {
      return fail('NOT_FOUND', `Order item "${command.orderItemId}" was not found on order ${order.id}.`);
    }
    const batchIndex = ds.inventoryBatches.findIndex((b) => b.id === command.batchId);
    if (batchIndex === -1) {
      return fail('NOT_FOUND', `Inventory batch "${command.batchId}" was not found.`);
    }
    const batch = ds.inventoryBatches[batchIndex];

    // Step 4: Optimistic concurrency check MUST run BEFORE shelf-life/availability/business validation.
    const versionCheck = checkExpectedVersion(
      batch.id,
      command.expectedBatchVersion,
      batch.version
    );
    if (!versionCheck.ok) {
      return fail('VERSION_CONFLICT', versionCheck.message, {
        batchId: batch.id,
        expectedVersion: command.expectedBatchVersion,
        currentVersion: batch.version,
        currentBatch: batch
      });
    }

    if (!ALLOCATABLE_ORDER_STATUSES.has(order.status)) {
      return fail(
        'VALIDATION',
        `Order ${order.id} has status ${order.status} and must be commercially approved before allocation.`
      );
    }

    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const lineProgressList = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const lineProgress = lineProgressList.find((lp) => lp.orderItemId === orderItem.id)!;

    // Validate substitution linkage & product match
    const requestedSubId = command.substitutionId ?? lineProgress.activeSubstitutionId;
    if (command.substitutionId) {
      const sub = orderSubs.find(
        (s) => s.id === command.substitutionId && s.orderItemId === orderItem.id
      );
      if (!sub) {
        return fail('NOT_FOUND', `Substitution "${command.substitutionId}" not found for line ${orderItem.id}.`);
      }
      if (sub.status !== 'APPROVED') {
        return fail(
          'VALIDATION',
          `Substitution ${sub.id} is ${sub.status}; replacement stock may only be allocated after explicit customer approval.`
        );
      }
    }

    if (batch.productId !== lineProgress.effectiveProductId) {
      return fail(
        'VALIDATION',
        `Batch ${batch.id} holds product ${batch.productId}, which does not match required product ${lineProgress.effectiveProductId} for line ${orderItem.id}.`
      );
    }

    // Domain guard: prevent overlapping legacy/ledger allocations, over-fulfillment, or integrity violations.
    const overlapGuard = validateNewLedgerAllocationForLine(lineProgress, command.quantity);
    if (!overlapGuard.allowed) {
      return fail(
        lineProgress.hasIntegrityIssues ? 'DATA_INTEGRITY_ERROR' : 'VALIDATION',
        overlapGuard.reason ?? 'Allocation violates line commitment rules.'
      );
    }

    // Full domain batch validation: status, invariants, shelf-life at requestedDeliveryDate, available stock, line cap.
    const batchValidation = validateSingleBatchAllocationRequest(
      batch,
      customer,
      order.requestedDeliveryDate,
      this.clock.todayDate(),
      command.quantity,
      lineProgress.unallocatedRemainingQty
    );
    if (!batchValidation.ok) {
      return fail(batchValidation.code, batchValidation.message, {
        eligibility: batchValidation.eligibility
      });
    }

    // Pure atomic batch transition
    const mutation = applyAllocationToBatch(batch, command.quantity);
    if (!mutation.ok) {
      return fail(mutation.code, mutation.message);
    }

    const allocationId = this.store.nextId('ALLOC');
    const newAllocation: OrderAllocation = {
      id: allocationId,
      orderId: order.id,
      orderItemId: orderItem.id,
      batchId: batch.id,
      productId: batch.productId,
      quantity: command.quantity,
      substitutionId: requestedSubId ?? null,
      allocatedAt: this.clock.nowIso(),
      operationId: command.operationId
    };

    const nextBatches = ds.inventoryBatches.slice();
    nextBatches[batchIndex] = mutation.batch;
    const nextAllocations = [...ds.allocations, newAllocation];

    const updatedProgress = deriveAllOrderLineProgress(
      order,
      [...orderAllocs, newAllocation],
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const nextOrderStatus = deriveOrderStatusAfterAllocationChange(
      order.status,
      updatedProgress
    );
    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = {
      ...order,
      status: nextOrderStatus,
      version: order.version + 1
    };

    const nextDataset: FreshFlowRuntimeDataset = {
      ...ds,
      inventoryBatches: nextBatches,
      allocations: nextAllocations,
      orders: nextOrders
    };

    const result = ok<AllocationResult>({
      allocationId,
      orderId: order.id,
      orderItemId: orderItem.id,
      batchId: batch.id,
      productId: batch.productId,
      allocatedQuantity: command.quantity,
      batchAvailableQuantity: mutation.metrics.availableQty,
      newBatchVersion: mutation.batch.version,
      orderStatus: nextOrderStatus,
      substitutionId: requestedSubId ?? null
    });

    this.store.commitAtomic({
      nextDataset,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'INVENTORY_ALLOCATED',
        targetId: order.id,
        description: `Allocated ${command.quantity} of ${batch.productId} from ${batch.id} to ${order.id}/${orderItem.id}.`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async allocateMultiple(
    command: MultiBatchAllocationCommand
  ): Promise<ApiResult<MultiBatchAllocationResult>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail(
        'NETWORK',
        'Simulated write failure: multi-batch allocation was not committed. No batch was modified.'
      );
    }

    const idem = this.checkIdempotency<MultiBatchAllocationResult>(
      command.operationId,
      'allocateMultiple',
      {
        orderId: command.orderId,
        orderItemId: command.orderItemId,
        entries: command.entries,
        substitutionId: command.substitutionId ?? null
      }
    );
    if (idem.hit) {
      return idem.result;
    }

    if (!command.entries || command.entries.length === 0) {
      return fail('VALIDATION', 'At least one batch allocation entry is required.');
    }

    // Reject duplicate batchId entries within a single multi-batch allocation command
    // so one request can never double-increment a batch version or split duplicate rows.
    const seenEntryBatchIds = new Set<string>();
    for (const entry of command.entries) {
      if (seenEntryBatchIds.has(entry.batchId)) {
        return fail(
          'VALIDATION',
          `Duplicate batch "${entry.batchId}" in multi-batch allocation plan. Combine quantities for the same batch into a single entry.`
        );
      }
      seenEntryBatchIds.add(entry.batchId);
    }

    const ds = this.store.getDatasetSnapshot();
    const orderIndex = ds.orders.findIndex((o) => o.id === command.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];
    const customer = ds.customers.find((c) => c.id === order.customerId);
    if (!customer) {
      return fail('DATA_INTEGRITY_ERROR', `Customer "${order.customerId}" not found.`);
    }
    const orderItem = order.items.find((i) => i.id === command.orderItemId);
    if (!orderItem) {
      return fail('NOT_FOUND', `Order item "${command.orderItemId}" not found on order ${order.id}.`);
    }

    // Lookup all batches & check versions BEFORE business validations
    const resolvedEntries: { batchIndex: number; batch: InventoryBatch; quantity: number }[] = [];
    for (const entry of command.entries) {
      const batchIndex = ds.inventoryBatches.findIndex((b) => b.id === entry.batchId);
      if (batchIndex === -1) {
        return fail('NOT_FOUND', `Inventory batch "${entry.batchId}" was not found.`);
      }
      const batch = ds.inventoryBatches[batchIndex];
      const vCheck = checkExpectedVersion(batch.id, entry.expectedBatchVersion, batch.version);
      if (!vCheck.ok) {
        return fail('VERSION_CONFLICT', vCheck.message, {
          batchId: batch.id,
          expectedVersion: entry.expectedBatchVersion,
          currentVersion: batch.version,
          currentBatch: batch
        });
      }
      resolvedEntries.push({ batchIndex, batch, quantity: entry.quantity });
    }

    if (!ALLOCATABLE_ORDER_STATUSES.has(order.status)) {
      return fail(
        'VALIDATION',
        `Order ${order.id} has status ${order.status} and must be commercially approved before allocation.`
      );
    }

    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const lineProgressList = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const lineProgress = lineProgressList.find((lp) => lp.orderItemId === orderItem.id)!;

    const requestedSubId = command.substitutionId ?? lineProgress.activeSubstitutionId;
    if (command.substitutionId) {
      const sub = orderSubs.find(
        (s) => s.id === command.substitutionId && s.orderItemId === orderItem.id
      );
      if (!sub || sub.status !== 'APPROVED') {
        return fail(
          'VALIDATION',
          `Substitution "${command.substitutionId}" must be APPROVED before allocating replacement stock.`
        );
      }
    }

    for (const entry of resolvedEntries) {
      if (entry.batch.productId !== lineProgress.effectiveProductId) {
        return fail(
          'VALIDATION',
          `Batch ${entry.batch.id} product (${entry.batch.productId}) does not match required product (${lineProgress.effectiveProductId}).`
        );
      }
    }

    const totalPlanned = resolvedEntries.reduce((sum, e) => sum + e.quantity, 0);
    const overlapGuard = validateNewLedgerAllocationForLine(lineProgress, totalPlanned);
    if (!overlapGuard.allowed) {
      return fail(
        lineProgress.hasIntegrityIssues ? 'DATA_INTEGRITY_ERROR' : 'VALIDATION',
        overlapGuard.reason ?? 'Multi-batch allocation violates line commitment rules.'
      );
    }

    // Validate full multi-batch eligibility & plan via Phase 1 domain rule
    const planValidation = validateEligibleMultiBatchAllocationPlan(
      lineProgress.unallocatedRemainingQty,
      resolvedEntries.map((e) => ({ batch: e.batch, quantity: e.quantity })),
      customer,
      order.requestedDeliveryDate,
      this.clock.todayDate()
    );
    if (!planValidation.valid) {
      const hasShelfLifeOrStatus = planValidation.errors.some(
        (e) => e.includes('requires at least') || e.includes('expires on') || e.includes('status')
      );
      const hasStock = planValidation.errors.some((e) => e.includes('is available'));
      return fail(
        hasShelfLifeOrStatus
          ? 'BATCH_INELIGIBLE'
          : hasStock
            ? 'INSUFFICIENT_STOCK'
            : 'VALIDATION',
        planValidation.errors.join(' ')
      );
    }

    // Stage all batch mutations atomically
    const stagedBatches = ds.inventoryBatches.slice();
    const createdAllocations: OrderAllocation[] = [];
    const allocationResults: AllocationResult[] = [];

    for (const entry of resolvedEntries) {
      const currentStagedBatch = stagedBatches[entry.batchIndex];
      const singleCheck = validateSingleBatchAllocationRequest(
        currentStagedBatch,
        customer,
        order.requestedDeliveryDate,
        this.clock.todayDate(),
        entry.quantity,
        lineProgress.unallocatedRemainingQty
      );
      if (!singleCheck.ok) {
        return fail(singleCheck.code, singleCheck.message);
      }
      const mutation = applyAllocationToBatch(currentStagedBatch, entry.quantity);
      if (!mutation.ok) {
        return fail(mutation.code, mutation.message);
      }
      stagedBatches[entry.batchIndex] = mutation.batch;

      const allocationId = this.store.nextId('ALLOC');
      const newAlloc: OrderAllocation = {
        id: allocationId,
        orderId: order.id,
        orderItemId: orderItem.id,
        batchId: mutation.batch.id,
        productId: mutation.batch.productId,
        quantity: entry.quantity,
        substitutionId: requestedSubId ?? null,
        allocatedAt: this.clock.nowIso(),
        operationId: command.operationId
      };
      createdAllocations.push(newAlloc);
      allocationResults.push({
        allocationId,
        orderId: order.id,
        orderItemId: orderItem.id,
        batchId: mutation.batch.id,
        productId: mutation.batch.productId,
        allocatedQuantity: entry.quantity,
        batchAvailableQuantity: mutation.metrics.availableQty,
        newBatchVersion: mutation.batch.version,
        orderStatus: order.status,
        substitutionId: requestedSubId ?? null
      });
    }

    const updatedProgress = deriveAllOrderLineProgress(
      order,
      [...orderAllocs, ...createdAllocations],
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const nextOrderStatus = deriveOrderStatusAfterAllocationChange(
      order.status,
      updatedProgress
    );

    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = {
      ...order,
      status: nextOrderStatus,
      version: order.version + 1
    };

    const nextDataset: FreshFlowRuntimeDataset = {
      ...ds,
      inventoryBatches: stagedBatches,
      allocations: [...ds.allocations, ...createdAllocations],
      orders: nextOrders
    };

    const finalAllocResults = allocationResults.map((r) => ({
      ...r,
      orderStatus: nextOrderStatus
    }));

    const result = ok<MultiBatchAllocationResult>({
      orderId: order.id,
      orderItemId: orderItem.id,
      allocations: finalAllocResults,
      totalAllocatedQuantity: totalPlanned,
      orderStatus: nextOrderStatus
    });

    this.store.commitAtomic({
      nextDataset,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'INVENTORY_ALLOCATED',
        targetId: order.id,
        description: `Allocated ${totalPlanned} across ${createdAllocations.length} batch(es) for ${order.id}/${orderItem.id}.`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async releaseAllocation(
    command: ReleaseAllocationCommand
  ): Promise<ApiResult<ReleaseAllocationResult>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: allocation release was not committed.');
    }

    const idem = this.checkIdempotency<ReleaseAllocationResult>(
      command.operationId,
      'releaseAllocation',
      {
        allocationId: command.allocationId,
        expectedBatchVersion: command.expectedBatchVersion
      }
    );
    if (idem.hit) {
      return idem.result;
    }

    const ds = this.store.getDatasetSnapshot();
    const allocIndex = ds.allocations.findIndex((a) => a.id === command.allocationId);
    if (allocIndex === -1) {
      return fail('NOT_FOUND', `Allocation "${command.allocationId}" was not found.`);
    }
    const alloc = ds.allocations[allocIndex];

    const batchIndex = ds.inventoryBatches.findIndex((b) => b.id === alloc.batchId);
    if (batchIndex === -1) {
      return fail('NOT_FOUND', `Batch "${alloc.batchId}" was not found.`);
    }
    const batch = ds.inventoryBatches[batchIndex];

    // Check version BEFORE business rules
    const vCheck = checkExpectedVersion(batch.id, command.expectedBatchVersion, batch.version);
    if (!vCheck.ok) {
      return fail('VERSION_CONFLICT', vCheck.message, {
        batchId: batch.id,
        expectedVersion: command.expectedBatchVersion,
        currentVersion: batch.version,
        currentBatch: batch
      });
    }

    const orderIndex = ds.orders.findIndex((o) => o.id === alloc.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${alloc.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];
    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);

    const ledgerSummary = computeRemainingLedgerAllocation(
      alloc.orderItemId,
      orderAllocs,
      orderFuls
    );
    const releasableQty = ledgerSummary.remainingByAllocationId.get(alloc.id) ?? 0;
    if (releasableQty <= 0) {
      return fail(
        'VALIDATION',
        `Allocation ${alloc.id} has no remaining un-dispatched stock to release.`
      );
    }

    const releaseMutation = applyReleaseToBatch(batch, releasableQty);
    if (!releaseMutation.ok) {
      return fail(releaseMutation.code, releaseMutation.message);
    }

    const nextBatches = ds.inventoryBatches.slice();
    nextBatches[batchIndex] = releaseMutation.batch;

    const alreadyDispatchedFromAlloc = alloc.quantity - releasableQty;
    const nextAllocations = ds.allocations.slice();
    if (alreadyDispatchedFromAlloc > 0) {
      // Preserve historical link for already-dispatched portion so fulfillment references stay valid.
      nextAllocations[allocIndex] = {
        ...alloc,
        quantity: alreadyDispatchedFromAlloc
      };
    } else {
      nextAllocations.splice(allocIndex, 1);
    }

    const nextOrderAllocs = nextAllocations.filter((a) => a.orderId === order.id);
    const updatedProgress = deriveAllOrderLineProgress(
      order,
      nextOrderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const nextOrderStatus = deriveOrderStatusAfterAllocationChange(
      order.status,
      updatedProgress
    );

    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = {
      ...order,
      status: nextOrderStatus,
      version: order.version + 1
    };

    const nextDataset: FreshFlowRuntimeDataset = {
      ...ds,
      inventoryBatches: nextBatches,
      allocations: nextAllocations,
      orders: nextOrders
    };

    const result = ok<ReleaseAllocationResult>({
      allocationId: alloc.id,
      orderId: order.id,
      orderItemId: alloc.orderItemId,
      batchId: batch.id,
      releasedQuantity: releasableQty,
      batchAvailableQuantity: releaseMutation.metrics.availableQty,
      newBatchVersion: releaseMutation.batch.version,
      orderStatus: nextOrderStatus
    });

    this.store.commitAtomic({
      nextDataset,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'ALLOCATION_RELEASED',
        targetId: batch.id,
        description: `Released ${releasableQty} from ${alloc.id} (${batch.id}) on order ${order.id}.`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async createFulfillment(
    command: CreateFulfillmentCommand
  ): Promise<ApiResult<Fulfillment>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail(
        'NETWORK',
        'Simulated write failure: shipment was not dispatched. Inventory and order progress are unchanged.'
      );
    }

    const idem = this.checkIdempotency<Fulfillment>(command.operationId, 'createFulfillment', {
      orderId: command.orderId,
      items: command.items,
      expectedOrderVersion: command.expectedOrderVersion ?? null
    });
    if (idem.hit) {
      return idem.result;
    }

    if (!command.items || command.items.length === 0) {
      return fail('VALIDATION', 'A shipment must include at least one line item.');
    }

    const ds = this.store.getDatasetSnapshot();
    const orderIndex = ds.orders.findIndex((o) => o.id === command.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];

    // Optional optimistic-concurrency guards on order & ledger batches run BEFORE business validation.
    if (command.expectedOrderVersion !== undefined) {
      const orderVersionCheck = checkExpectedVersion(
        order.id,
        command.expectedOrderVersion,
        order.version
      );
      if (!orderVersionCheck.ok) {
        return fail('VERSION_CONFLICT', orderVersionCheck.message, {
          orderId: order.id,
          expectedVersion: command.expectedOrderVersion,
          currentVersion: order.version,
          currentOrder: order
        });
      }
    }

    const orderAllocsForVersionCheck = ds.allocations.filter((a) => a.orderId === order.id);
    for (const input of command.items) {
      if (input.source === 'LEDGER_ALLOCATION' && input.expectedBatchVersion !== undefined) {
        const alloc = input.allocationId
          ? orderAllocsForVersionCheck.find((a) => a.id === input.allocationId)
          : undefined;
        const targetBatchId = alloc?.batchId ?? input.batchId;
        if (targetBatchId) {
          const currentBatch = ds.inventoryBatches.find((b) => b.id === targetBatchId);
          if (currentBatch) {
            const batchVersionCheck = checkExpectedVersion(
              currentBatch.id,
              input.expectedBatchVersion,
              currentBatch.version
            );
            if (!batchVersionCheck.ok) {
              return fail('VERSION_CONFLICT', batchVersionCheck.message, {
                batchId: currentBatch.id,
                expectedVersion: input.expectedBatchVersion,
                currentVersion: currentBatch.version,
                currentBatch
              });
            }
          }
        }
      }
    }

    if (!DISPATCHABLE_ORDER_STATUSES.has(order.status)) {
      return fail(
        'VALIDATION',
        `Order ${order.id} has status ${order.status} and cannot be dispatched.`
      );
    }

    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const lineProgressList = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const lineProgressById = new Map(lineProgressList.map((lp) => [lp.orderItemId, lp]));

    // Stage all batch updates & track cumulative dispatch per line/allocation so
    // multiple entries inside one shipment cannot combine to over-dispatch.
    const stagedBatches = ds.inventoryBatches.slice();
    const plannedTotalByLine = new Map<string, number>();
    const plannedLedgerByLine = new Map<string, number>();
    const plannedLegacyByLine = new Map<string, number>();
    const remainingAllocBalance = new Map<string, number>();
    const fulfillmentItems: FulfillmentItem[] = [];

    for (const lp of lineProgressList) {
      const ledgerSum = computeRemainingLedgerAllocation(lp.orderItemId, orderAllocs, orderFuls);
      for (const [allocId, bal] of ledgerSum.remainingByAllocationId.entries()) {
        remainingAllocBalance.set(allocId, bal);
      }
    }

    for (const input of command.items) {
      const lp = lineProgressById.get(input.orderItemId);
      if (!lp) {
        return fail('NOT_FOUND', `Order item "${input.orderItemId}" not found on order ${order.id}.`);
      }

      const dispatchCheck = validateNewDispatchForLine(lp, input.source, input.quantity);
      if (!dispatchCheck.allowed) {
        return fail(
          lp.hasIntegrityIssues || lp.isOverFulfilled ? 'DATA_INTEGRITY_ERROR' : 'VALIDATION',
          dispatchCheck.reason ?? 'Dispatch validation failed.'
        );
      }

      const nextLineTotal = (plannedTotalByLine.get(input.orderItemId) ?? 0) + input.quantity;
      if (nextLineTotal > lp.remainingQty) {
        return fail(
          'VALIDATION',
          `Total shipment quantity (${nextLineTotal}) for line ${input.orderItemId} exceeds remaining unfulfilled quantity (${lp.remainingQty}).`
        );
      }
      plannedTotalByLine.set(input.orderItemId, nextLineTotal);

      if (input.source === 'LEDGER_ALLOCATION') {
        const nextLedgerLine = (plannedLedgerByLine.get(input.orderItemId) ?? 0) + input.quantity;
        if (nextLedgerLine > lp.dispatchableLedgerQty) {
          return fail(
            'VALIDATION',
            `Planned ledger dispatch (${nextLedgerLine}) exceeds dispatchable ledger balance (${lp.dispatchableLedgerQty}) for line ${input.orderItemId}.`
          );
        }
        plannedLedgerByLine.set(input.orderItemId, nextLedgerLine);

        if (!input.allocationId) {
          return fail(
            'VALIDATION',
            `Ledger dispatch for line ${input.orderItemId} requires an explicit allocationId.`
          );
        }
        const alloc = orderAllocs.find(
          (a) => a.id === input.allocationId && a.orderItemId === input.orderItemId
        );
        if (!alloc) {
          return fail(
            'NOT_FOUND',
            `Allocation "${input.allocationId}" not found for order ${order.id} line ${input.orderItemId}.`
          );
        }
        const allocRemaining = remainingAllocBalance.get(alloc.id) ?? 0;
        if (input.quantity > allocRemaining) {
          return fail(
            'INSUFFICIENT_STOCK',
            `Cannot dispatch ${input.quantity} from allocation ${alloc.id}; only ${allocRemaining} remaining.`
          );
        }

        const batchIndex = stagedBatches.findIndex((b) => b.id === alloc.batchId);
        if (batchIndex === -1) {
          return fail('NOT_FOUND', `Batch "${alloc.batchId}" for allocation ${alloc.id} not found.`);
        }

        const batchDispatch = applyLedgerDispatchToBatch(
          stagedBatches[batchIndex],
          input.quantity
        );
        if (!batchDispatch.ok) {
          return fail(batchDispatch.code, batchDispatch.message);
        }

        stagedBatches[batchIndex] = batchDispatch.batch;
        remainingAllocBalance.set(alloc.id, allocRemaining - input.quantity);

        fulfillmentItems.push({
          orderItemId: input.orderItemId,
          productId: alloc.productId,
          qty: input.quantity,
          source: 'LEDGER_ALLOCATION',
          batchId: alloc.batchId,
          allocationId: alloc.id,
          substitutionId: alloc.substitutionId
        });
      } else {
        // LEGACY_ALLOCATION: never mutate an arbitrary inventory batch.
        const nextLegacyLine = (plannedLegacyByLine.get(input.orderItemId) ?? 0) + input.quantity;
        if (nextLegacyLine > lp.dispatchableLegacyQty) {
          return fail(
            'VALIDATION',
            `Planned legacy dispatch (${nextLegacyLine}) exceeds dispatchable legacy balance (${lp.dispatchableLegacyQty}) for line ${input.orderItemId}.`
          );
        }
        plannedLegacyByLine.set(input.orderItemId, nextLegacyLine);

        fulfillmentItems.push({
          orderItemId: input.orderItemId,
          productId: lp.effectiveProductId,
          qty: input.quantity,
          source: 'LEGACY_ALLOCATION',
          batchId: null,
          allocationId: null,
          substitutionId: lp.activeSubstitutionId
        });
      }
    }

    const nextShipmentNo =
      orderFuls.reduce((max, f) => Math.max(max, f.shipmentNo), 0) + 1;
    const newFulfillment: Fulfillment = {
      id: this.store.nextId('FUL'),
      orderId: order.id,
      shipmentNo: nextShipmentNo,
      status: 'DISPATCHED',
      dispatchedAt: this.clock.nowIso(),
      items: fulfillmentItems
    };

    const nextOrderFulfillments = [...orderFuls, newFulfillment];
    const updatedLineProgress = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      nextOrderFulfillments,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const nextOrderStatus = deriveOrderStatusAfterFulfillmentOrResolution(
      order.status,
      updatedLineProgress
    );

    const updatedOrderItems = order.items.map((item) => {
      const lp = updatedLineProgress.find((p) => p.orderItemId === item.id)!;
      return {
        ...item,
        fulfilledQty: lp.fulfilledQty
      };
    });

    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = {
      ...order,
      status: nextOrderStatus,
      items: updatedOrderItems,
      version: order.version + 1
    };

    const nextDataset: FreshFlowRuntimeDataset = {
      ...ds,
      inventoryBatches: stagedBatches,
      fulfillments: [...ds.fulfillments, newFulfillment],
      orders: nextOrders
    };

    const result = ok(newFulfillment);

    this.store.commitAtomic({
      nextDataset,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'FULFILLMENT_DISPATCHED',
        targetId: order.id,
        description: `Dispatched shipment #${nextShipmentNo} (${newFulfillment.id}) for ${order.id}; status -> ${nextOrderStatus}.`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async resolveOrderLine(command: ResolveOrderLineCommand): Promise<ApiResult<Order>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: line resolution was not saved.');
    }

    const idem = this.checkIdempotency<Order>(command.operationId, 'resolveOrderLine', {
      orderId: command.orderId,
      orderItemId: command.orderItemId,
      note: command.note
    });
    if (idem.hit) {
      return idem.result;
    }

    if (!command.note || command.note.trim().length < 3) {
      return fail('VALIDATION', 'Provide a resolution note explaining why the remaining quantity is being closed.');
    }

    const ds = this.store.getDatasetSnapshot();
    const orderIndex = ds.orders.findIndex((o) => o.id === command.orderId);
    if (orderIndex === -1) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    const order = ds.orders[orderIndex];
    if (!RESOLVABLE_ORDER_STATUSES.has(order.status)) {
      return fail(
        'VALIDATION',
        `Order ${order.id} has status ${order.status}. Remaining line quantities may only be resolved on PARTIALLY_FULFILLED orders.`
      );
    }

    const itemIndex = order.items.findIndex((i) => i.id === command.orderItemId);
    if (itemIndex === -1) {
      return fail('NOT_FOUND', `Order item "${command.orderItemId}" was not found.`);
    }

    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const currentProgress = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const targetProgress = currentProgress.find((lp) => lp.orderItemId === command.orderItemId)!;

    if (targetProgress.isOverFulfilled || targetProgress.hasIntegrityIssues) {
      return fail(
        'DATA_INTEGRITY_ERROR',
        `Line ${command.orderItemId} has unresolved over-fulfillment or integrity issues and cannot be closed via normal resolution.`
      );
    }
    if (targetProgress.resolutionStatus === 'RESOLVED') {
      return fail(
        'VALIDATION',
        `Line ${command.orderItemId} is already marked RESOLVED.`
      );
    }
    if (targetProgress.remainingQty <= 0) {
      return fail(
        'VALIDATION',
        `Line ${command.orderItemId} has no remaining unfulfilled quantity to resolve.`
      );
    }
    if (targetProgress.totalActiveAllocatedQty > 0) {
      return fail(
        'VALIDATION',
        `Release or dispatch active allocations (${targetProgress.totalActiveAllocatedQty}) on line ${command.orderItemId} before resolving its remainder.`
      );
    }

    const updatedItems = order.items.slice();
    updatedItems[itemIndex] = {
      ...order.items[itemIndex],
      resolutionStatus: 'RESOLVED',
      resolutionNote: command.note.trim()
    };

    const candidateOrder: Order = {
      ...order,
      items: updatedItems
    };
    const nextProgress = deriveAllOrderLineProgress(
      candidateOrder,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    );
    const nextStatus = deriveOrderStatusAfterFulfillmentOrResolution(order.status, nextProgress);

    const updatedOrder: Order = {
      ...candidateOrder,
      status: nextStatus,
      version: order.version + 1
    };

    const nextOrders = ds.orders.slice();
    nextOrders[orderIndex] = updatedOrder;
    const result = ok(updatedOrder);

    this.store.commitAtomic({
      nextDataset: { ...ds, orders: nextOrders },
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'LINE_RESOLVED',
        targetId: order.id,
        description: `Resolved remaining quantity on ${order.id}/${command.orderItemId}: ${command.note.trim()}`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async proposeSubstitution(
    command: SubstitutionCommand
  ): Promise<ApiResult<SubstitutionRequest>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: substitution proposal was not saved.');
    }

    const idem = this.checkIdempotency<SubstitutionRequest>(
      command.operationId,
      'proposeSubstitution',
      {
        orderId: command.orderId,
        orderItemId: command.orderItemId,
        proposedProductId: command.proposedProductId,
        proposedQty: command.proposedQty,
        proposedUnitPrice: command.proposedUnitPrice
      }
    );
    if (idem.hit) {
      return idem.result;
    }

    const qtyCheck = validatePositiveQuantity(command.proposedQty, 'Proposed substitution quantity');
    if (!qtyCheck.valid) {
      return fail('VALIDATION', qtyCheck.reason);
    }
    const priceCheck = validateNonNegativeQuantity(command.proposedUnitPrice, 'Proposed unit price');
    if (!priceCheck.valid) {
      return fail('VALIDATION', priceCheck.reason);
    }

    const ds = this.store.getDatasetSnapshot();
    const order = ds.orders.find((o) => o.id === command.orderId);
    if (!order) {
      return fail('NOT_FOUND', `Order "${command.orderId}" was not found.`);
    }
    if (order.status === 'FULFILLED') {
      return fail(
        'VALIDATION',
        `Order ${order.id} is already FULFILLED and cannot accept substitution proposals.`
      );
    }
    const orderItem = order.items.find((i) => i.id === command.orderItemId);
    if (!orderItem) {
      return fail('NOT_FOUND', `Order item "${command.orderItemId}" was not found.`);
    }

    const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
    const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
    const lineProgress = deriveAllOrderLineProgress(
      order,
      orderAllocs,
      orderFuls,
      orderSubs,
      this.store.getSeedPreAllocatedOrderIds()
    ).find((lp) => lp.orderItemId === orderItem.id)!;

    if (lineProgress.hasIntegrityIssues || lineProgress.isOverFulfilled) {
      return fail(
        'DATA_INTEGRITY_ERROR',
        `Order line ${orderItem.id} has integrity or over-fulfillment issues and cannot receive a substitution proposal.`
      );
    }
    if (lineProgress.resolutionStatus === 'RESOLVED') {
      return fail(
        'VALIDATION',
        `Order line ${orderItem.id} is already RESOLVED and cannot accept a substitution proposal.`
      );
    }
    if (lineProgress.remainingQty <= 0) {
      return fail(
        'VALIDATION',
        `Order line ${orderItem.id} is already completely fulfilled (${lineProgress.fulfilledQty}/${lineProgress.effectiveTargetQty}) and cannot accept a substitution proposal.`
      );
    }

    const proposedProduct = ds.products.find((p) => p.id === command.proposedProductId);
    if (!proposedProduct || !proposedProduct.active) {
      return fail('VALIDATION', `Proposed replacement product "${command.proposedProductId}" is not active.`);
    }
    if (proposedProduct.id === orderItem.productId) {
      return fail('VALIDATION', 'Proposed replacement product must differ from the originally requested product.');
    }

    const existingPending = ds.substitutionRequests.find(
      (s) =>
        s.orderId === order.id &&
        s.orderItemId === orderItem.id &&
        (s.status === 'PENDING_CUSTOMER_APPROVAL' || s.status === 'APPROVED')
    );
    if (existingPending) {
      return fail(
        'VALIDATION',
        `Order line ${orderItem.id} already has an active substitution request (${existingPending.id} — ${existingPending.status}).`
      );
    }

    const newSub: SubstitutionRequest = {
      id: this.store.nextId('SUB'),
      orderId: order.id,
      orderItemId: orderItem.id,
      requestedProductId: orderItem.productId,
      proposedProductId: proposedProduct.id,
      requestedQty: orderItem.requestedQty,
      proposedQty: qtyCheck.value,
      status: 'PENDING_CUSTOMER_APPROVAL',
      proposedUnitPrice: priceCheck.value
    };

    const result = ok(newSub);
    this.store.commitAtomic({
      nextDataset: {
        ...ds,
        substitutionRequests: [...ds.substitutionRequests, newSub]
      },
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'SUBSTITUTION_PROPOSED',
        targetId: newSub.id,
        description: `Proposed ${proposedProduct.name} (${proposedProduct.id}) to replace ${orderItem.productId} on ${order.id}/${orderItem.id}.`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  async updateSubstitutionStatus(
    command: UpdateSubstitutionStatusCommand
  ): Promise<ApiResult<SubstitutionRequest>> {
    await this.delay('write');

    if (this.store.consumeFailNextWrite()) {
      return fail('NETWORK', 'Simulated write failure: substitution decision was not saved.');
    }

    const idem = this.checkIdempotency<SubstitutionRequest>(
      command.operationId,
      'updateSubstitutionStatus',
      {
        substitutionId: command.substitutionId,
        status: command.status,
        decisionNote: command.decisionNote ?? ''
      }
    );
    if (idem.hit) {
      return idem.result;
    }

    const ds = this.store.getDatasetSnapshot();
    const subIndex = ds.substitutionRequests.findIndex((s) => s.id === command.substitutionId);
    if (subIndex === -1) {
      return fail('NOT_FOUND', `Substitution "${command.substitutionId}" was not found.`);
    }
    const existing = ds.substitutionRequests[subIndex];

    if (!canTransitionSubstitutionStatus(existing.status, command.status)) {
      return fail(
        'VALIDATION',
        `Substitution ${existing.id} cannot transition from ${existing.status} to ${command.status}.`
      );
    }

    if (command.status === 'APPROVED') {
      const order = ds.orders.find((o) => o.id === existing.orderId);
      if (!order) {
        return fail('NOT_FOUND', `Order "${existing.orderId}" for substitution ${existing.id} was not found.`);
      }
      if (order.status === 'FULFILLED') {
        return fail(
          'VALIDATION',
          `Cannot approve substitution ${existing.id}: order ${order.id} is already FULFILLED.`
        );
      }

      const orderAllocs = ds.allocations.filter((a) => a.orderId === order.id);
      const orderFuls = ds.fulfillments.filter((f) => f.orderId === order.id);
      const orderSubs = ds.substitutionRequests.filter((s) => s.orderId === order.id);
      const lineProgress = deriveAllOrderLineProgress(
        order,
        orderAllocs,
        orderFuls,
        orderSubs,
        this.store.getSeedPreAllocatedOrderIds()
      ).find((lp) => lp.orderItemId === existing.orderItemId);

      if (!lineProgress) {
        return fail(
          'NOT_FOUND',
          `Order item "${existing.orderItemId}" on order ${order.id} was not found.`
        );
      }
      if (lineProgress.hasIntegrityIssues || lineProgress.isOverFulfilled) {
        return fail(
          'DATA_INTEGRITY_ERROR',
          `Cannot approve substitution ${existing.id}: line ${existing.orderItemId} has unresolved integrity or over-fulfillment issues.`
        );
      }
      if (lineProgress.resolutionStatus === 'RESOLVED') {
        return fail(
          'VALIDATION',
          `Cannot approve substitution ${existing.id}: line ${existing.orderItemId} is already RESOLVED.`
        );
      }
      if (lineProgress.remainingQty <= 0) {
        return fail(
          'VALIDATION',
          `Cannot approve substitution ${existing.id}: line ${existing.orderItemId} is already completely fulfilled.`
        );
      }

      // Never allow changing effectiveProductId while active ledger allocations or
      // legacy commitments still hold the original product on this line.
      if (lineProgress.ledgerAllocatedQty > 0 || lineProgress.legacyAllocatedQty > 0) {
        const parts: string[] = [];
        if (lineProgress.ledgerAllocatedQty > 0) {
          parts.push(`${lineProgress.ledgerAllocatedQty} active ledger-allocated unit(s)`);
        }
        if (lineProgress.legacyAllocatedQty > 0) {
          parts.push(`${lineProgress.legacyAllocatedQty} pre-seeded legacy commitment unit(s)`);
        }
        return fail(
          'VALIDATION',
          `Cannot approve substitution ${existing.id} while line ${existing.orderItemId} still holds ${parts.join(' and ')} for original product ${existing.requestedProductId}. Release or reconcile existing allocations before approving replacement.`
        );
      }
    }

    // Approval NEVER automatically allocates replacement stock and NEVER overwrites the original OrderItem.
    const updated: SubstitutionRequest = {
      ...existing,
      status: command.status,
      decidedAt: this.clock.nowIso(),
      decisionNote: command.decisionNote?.trim() || undefined
    };

    const nextSubs = ds.substitutionRequests.slice();
    nextSubs[subIndex] = updated;
    const result = ok(updated);

    this.store.commitAtomic({
      nextDataset: { ...ds, substitutionRequests: nextSubs },
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'SUBSTITUTION_DECIDED',
        targetId: updated.id,
        description: `Substitution ${updated.id} marked ${updated.status} (no automatic stock allocation).`
      },
      idempotency: { operationId: command.operationId, payloadHash: idem.hash, result }
    });

    return deepClone(result);
  }

  // ==================== RESET & SIMULATION CONTROLS ====================

  async reset(): Promise<ApiResult<void>> {
    await this.delay('write', this.store.isLatencyEnabled() ? 300 : 0);
    this.clock.reset();
    this.store.reset(this.clock.nowIso());
    return ok(undefined);
  }

  async getSimulationState(): Promise<ApiResult<RuntimeSimulationState>> {
    await this.delay('read', 0);
    return ok(this.store.getSimulationState());
  }

  setLatencyEnabled(enabled: boolean): void {
    this.store.setLatencyEnabled(enabled);
  }

  setFailNextWrite(enabled: boolean): void {
    this.store.setFailNextWrite(enabled);
  }

  setStaleSearchDelayEnabled(enabled: boolean): void {
    this.store.setStaleSearchDelayEnabled(enabled);
  }

  /**
   * Simulates a concurrent server-side allocation by another operator (defaulting to
   * EVT-001 on B-001 reducing available stock by 10 KG and incrementing batch version).
   */
  async triggerConcurrentInventoryEvent(
    command?: TriggerConcurrentEventCommand
  ): Promise<ApiResult<InventoryBatch>> {
    await this.delay('write', this.store.isLatencyEnabled() ? 250 : 0);
    const ds = this.store.getDatasetSnapshot();
    const targetBatchId = command?.batchId ?? ds.simulation.conflictBatchIds[0] ?? 'B-001';
    const deductQty = command?.deductQty ?? 10;

    const batchIndex = ds.inventoryBatches.findIndex((b) => b.id === targetBatchId);
    if (batchIndex === -1) {
      return fail('NOT_FOUND', `Batch "${targetBatchId}" was not found.`);
    }
    const batch = ds.inventoryBatches[batchIndex];
    if (batch.status !== 'AVAILABLE') {
      return fail(
        'BATCH_INELIGIBLE',
        `Cannot simulate concurrent allocation on batch ${batch.id} with status ${batch.status}; only AVAILABLE batches can be allocated.`
      );
    }
    const expiryStatus = evaluateBatchExpiryAsOf(batch, this.clock.todayDate());
    if (expiryStatus.alertLevel === 'EXPIRED') {
      return fail(
        'BATCH_INELIGIBLE',
        `Cannot simulate concurrent allocation on expired batch ${batch.id} (expired ${batch.expiryDate}).`
      );
    }

    const metrics = calculateBatchMetrics(batch);
    if (!metrics.isInvariantValid || metrics.availableQty < deductQty) {
      return fail(
        'INSUFFICIENT_STOCK',
        `Cannot simulate concurrent allocation of ${deductQty} on ${batch.id}; only ${metrics.availableQty} available.`
      );
    }

    const mutation = applyAllocationToBatch(batch, deductQty);
    if (!mutation.ok) {
      return fail(mutation.code, mutation.message);
    }

    const nextBatches = ds.inventoryBatches.slice();
    nextBatches[batchIndex] = mutation.batch;

    const serverEvent: ServerEvent = {
      id: targetBatchId === 'B-001' ? 'EVT-001' : this.store.nextId('EVT'),
      type: 'INVENTORY_CHANGED',
      targetId: targetBatchId,
      at: this.clock.nowIso(),
      description:
        command?.description ??
        `Simulated concurrent allocation reduced ${targetBatchId} available stock by ${deductQty} (v${batch.version} -> v${mutation.batch.version}).`
    };

    this.store.commitAtomic({
      nextDataset: { ...ds, inventoryBatches: nextBatches },
      serverEvent,
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'SIMULATION_CONCURRENT_EVENT',
        targetId: targetBatchId,
        description: serverEvent.description
      }
    });

    return ok(deepClone(mutation.batch));
  }

  /**
   * Controlled live price simulation (Scenario #5).
   * Updates live `Product.basePrice` or `PricingAgreement.unitPrice` without ever
   * rewriting historical orders' `unitPriceSnapshot`.
   */
  async simulateLivePriceChange(
    command: SimulatePriceChangeCommand
  ): Promise<ApiResult<{ targetId: string; newUnitPrice: number }>> {
    await this.delay('write', this.store.isLatencyEnabled() ? 300 : 0);

    const priceCheck = validateNonNegativeQuantity(command.newUnitPrice, 'Simulated unit price');
    if (!priceCheck.valid) {
      return fail('VALIDATION', priceCheck.reason);
    }

    const ds = this.store.getDatasetSnapshot();

    if (command.target === 'PRODUCT_BASE_PRICE') {
      const idx = ds.products.findIndex((p) => p.id === command.targetId);
      if (idx === -1) {
        return fail('NOT_FOUND', `Product "${command.targetId}" not found.`);
      }
      const prev = ds.products[idx];
      const nextProducts = ds.products.slice();
      nextProducts[idx] = { ...prev, basePrice: priceCheck.value };

      this.store.commitAtomic({
        nextDataset: { ...ds, products: nextProducts },
        event: {
          id: this.store.nextId('LOG'),
          at: this.clock.nowIso(),
          type: 'SIMULATION_PRICE_CHANGED',
          targetId: prev.id,
          description: `Simulated live base price change on ${prev.name} (${prev.id}): ${prev.basePrice} -> ${priceCheck.value} EGP (historical order snapshots preserved).`
        }
      });

      return ok({ targetId: prev.id, newUnitPrice: priceCheck.value });
    }

    const agrIdx = ds.pricingAgreements.findIndex((a) => a.id === command.targetId);
    if (agrIdx === -1) {
      return fail('NOT_FOUND', `Pricing agreement "${command.targetId}" not found.`);
    }
    const prevAgr = ds.pricingAgreements[agrIdx];
    const nextAgreements = ds.pricingAgreements.slice();
    nextAgreements[agrIdx] = { ...prevAgr, unitPrice: priceCheck.value };

    this.store.commitAtomic({
      nextDataset: { ...ds, pricingAgreements: nextAgreements },
      event: {
        id: this.store.nextId('LOG'),
        at: this.clock.nowIso(),
        type: 'SIMULATION_PRICE_CHANGED',
        targetId: prevAgr.id,
        description: `Simulated live agreement price change on ${prevAgr.id} (${prevAgr.customerId}/${prevAgr.productId}): ${prevAgr.unitPrice} -> ${priceCheck.value} EGP (historical order snapshots preserved).`
      }
    });

    return ok({ targetId: prevAgr.id, newUnitPrice: priceCheck.value });
  }
}
