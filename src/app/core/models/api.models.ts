import { Customer } from './customer.models';
import { InventoryBatch, InventoryBatchSeed, Supplier, Warehouse } from './inventory.models';
import {
  Fulfillment,
  FulfillmentLineSource,
  Order,
  OrderAllocation,
  OrderStatus,
  SubstitutionRequest,
  SubstitutionStatus
} from './order.models';
import { PricingAgreement, Product, Promotion } from './product.models';

export type ApiErrorCode =
  | 'VALIDATION'
  | 'INSUFFICIENT_STOCK'
  | 'BATCH_INELIGIBLE'
  | 'CREDIT_BLOCK'
  | 'ACCOUNT_ON_HOLD'
  | 'ORDER_ON_HOLD'
  | 'VERSION_CONFLICT'
  | 'NOT_FOUND'
  | 'NETWORK'
  | 'DATA_INTEGRITY_ERROR'
  | 'IDEMPOTENCY_CONFLICT';

export interface ApiError {
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: unknown;
}

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: ApiError };

export interface Versioned {
  readonly version: number;
}

export interface AllocationCommand {
  readonly orderId: string;
  readonly orderItemId: string;
  readonly batchId: string;
  readonly quantity: number;
  readonly expectedBatchVersion: number;
  readonly operationId: string;
  readonly substitutionId?: string | null;
}

export interface AllocationResult {
  readonly allocationId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly batchId: string;
  readonly productId: string;
  readonly allocatedQuantity: number;
  readonly batchAvailableQuantity: number;
  readonly newBatchVersion: number;
  readonly orderStatus: OrderStatus;
  readonly substitutionId: string | null;
}

export interface MultiBatchAllocationEntry {
  readonly batchId: string;
  readonly quantity: number;
  readonly expectedBatchVersion: number;
}

export interface MultiBatchAllocationCommand {
  readonly orderId: string;
  readonly orderItemId: string;
  readonly entries: readonly MultiBatchAllocationEntry[];
  readonly operationId: string;
  readonly substitutionId?: string | null;
}

export interface MultiBatchAllocationResult {
  readonly orderId: string;
  readonly orderItemId: string;
  readonly allocations: readonly AllocationResult[];
  readonly totalAllocatedQuantity: number;
  readonly orderStatus: OrderStatus;
}

export interface ReleaseAllocationCommand {
  readonly allocationId: string;
  readonly expectedBatchVersion: number;
  readonly operationId: string;
}

export interface ReleaseAllocationResult {
  readonly allocationId: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly batchId: string;
  readonly releasedQuantity: number;
  readonly batchAvailableQuantity: number;
  readonly newBatchVersion: number;
  readonly orderStatus: OrderStatus;
}

export interface FulfillmentItemInput {
  readonly orderItemId: string;
  readonly quantity: number;
  readonly source: FulfillmentLineSource;
  /** Required for LEDGER_ALLOCATION; null for LEGACY_ALLOCATION. */
  readonly allocationId: string | null;
  readonly batchId: string | null;
  readonly substitutionId?: string | null;
  /** Optional optimistic-concurrency guard checked on ledger-backed batch dispatches. */
  readonly expectedBatchVersion?: number;
}

export interface CreateFulfillmentCommand {
  readonly orderId: string;
  readonly items: readonly FulfillmentItemInput[];
  readonly operationId: string;
  /** Optional optimistic-concurrency guard checked against `order.version`. */
  readonly expectedOrderVersion?: number;
}

export interface SubstitutionCommand {
  readonly orderId: string;
  readonly orderItemId: string;
  readonly proposedProductId: string;
  readonly proposedQty: number;
  readonly proposedUnitPrice: number;
  readonly operationId: string;
}

export interface UpdateSubstitutionStatusCommand {
  readonly substitutionId: string;
  readonly status: Extract<SubstitutionStatus, 'APPROVED' | 'REJECTED'>;
  readonly decisionNote?: string;
  readonly operationId: string;
}

export type ReviewOrderAction = 'APPROVE' | 'PLACE_ON_HOLD' | 'RELEASE_HOLD';

export interface ReviewOrderCommand {
  readonly orderId: string;
  readonly action: ReviewOrderAction;
  readonly operationId: string;
  /** Optional optimistic-concurrency guard checked against `order.version`. */
  readonly expectedOrderVersion?: number;
}

export interface ResolveOrderLineCommand {
  readonly orderId: string;
  readonly orderItemId: string;
  readonly note: string;
  readonly operationId: string;
}

export interface OrderFilter {
  readonly search?: string;
  readonly status?: OrderStatus | 'ALL';
  readonly customerId?: string;
  readonly alertType?: 'PENDING_REVIEW' | 'ALLOCATION_ISSUES' | 'DISPATCH_QUEUE' | 'CREDIT_ALERTS';
}

export interface DashboardAlertItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly severity: 'CRITICAL' | 'WARNING' | 'INFO';
  readonly route: readonly string[];
  readonly queryParams?: Readonly<Record<string, string>>;
}

export interface DashboardSummary {
  readonly asOf: string;
  readonly pendingReviewCount: number;
  readonly allocationIssuesCount: number;
  readonly expiringBatchesCount: number;
  readonly dispatchQueueCount: number;
  readonly creditAlertsCount: number;
  readonly pendingSubstitutionsCount: number;
  readonly pendingReviewItems: readonly DashboardAlertItem[];
  readonly allocationIssueItems: readonly DashboardAlertItem[];
  readonly expiringBatchItems: readonly DashboardAlertItem[];
  readonly dispatchQueueItems: readonly DashboardAlertItem[];
  readonly creditAlertItems: readonly DashboardAlertItem[];
}

export interface SimulationLatencyConfig {
  readonly readMin: number;
  readonly readMax: number;
  readonly writeMin: number;
  readonly writeMax: number;
}

export interface ServerEvent {
  readonly id: string;
  readonly type: string;
  readonly targetId: string;
  readonly at: string;
  readonly description: string;
}

export interface SimulationConfig {
  readonly latencyMs: SimulationLatencyConfig;
  readonly enableVersionConflicts: boolean;
  readonly enableRandomFailures: boolean;
  readonly conflictBatchIds: readonly string[];
  readonly serverEvents: readonly ServerEvent[];
}

export interface DatasetMeta {
  readonly datasetVersion: string;
  readonly currency: string;
  readonly timezone: string;
  readonly asOf: string;
  readonly notes: string;
}

export interface FreshFlowSeedDataset {
  readonly meta: DatasetMeta;
  readonly customers: readonly Customer[];
  readonly products: readonly Product[];
  readonly pricingAgreements: readonly PricingAgreement[];
  readonly promotions: readonly Promotion[];
  readonly inventoryBatches: readonly InventoryBatchSeed[];
  readonly orders: readonly Order[];
  readonly fulfillments: readonly Fulfillment[];
  readonly substitutionRequests: readonly SubstitutionRequest[];
  readonly warehouses: readonly Warehouse[];
  readonly suppliers: readonly Supplier[];
  readonly simulation: SimulationConfig;
}

export interface FreshFlowRuntimeDataset extends Omit<FreshFlowSeedDataset, 'inventoryBatches'> {
  readonly inventoryBatches: readonly InventoryBatch[];
  readonly allocations: readonly OrderAllocation[];
}

export interface SimulatePriceChangeCommand {
  readonly target: 'PRODUCT_BASE_PRICE' | 'PRICING_AGREEMENT';
  readonly targetId: string;
  readonly newUnitPrice: number;
}

export interface TriggerConcurrentEventCommand {
  readonly batchId?: string;
  readonly deductQty?: number;
  readonly description?: string;
}

export interface OperationalEventLogEntry {
  readonly id: string;
  readonly at: string;
  readonly type:
    | 'ORDER_REVIEWED'
    | 'INVENTORY_ALLOCATED'
    | 'ALLOCATION_RELEASED'
    | 'FULFILLMENT_DISPATCHED'
    | 'LINE_RESOLVED'
    | 'SUBSTITUTION_PROPOSED'
    | 'SUBSTITUTION_DECIDED'
    | 'SIMULATION_CONCURRENT_EVENT'
    | 'SIMULATION_PRICE_CHANGED'
    | 'DATASET_RESET';
  readonly targetId: string;
  readonly description: string;
}

export interface RuntimeSimulationState {
  readonly latencyEnabled: boolean;
  readonly failNextWrite: boolean;
  readonly staleSearchDelayEnabled: boolean;
  readonly conflictBatchIds: readonly string[];
  readonly appliedConcurrentEvents: readonly ServerEvent[];
  readonly lastResetAt: string | null;
}

export interface CustomerDetails {
  readonly customer: Customer;
  readonly creditExposure: import('./customer.models').CreditExposureSummary;
  readonly pricingAgreements: readonly PricingAgreement[];
  readonly orders: readonly Order[];
}
