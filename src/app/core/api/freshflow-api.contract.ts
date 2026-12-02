import { InjectionToken } from '@angular/core';
import {
  AllocationCommand,
  AllocationResult,
  ApiResult,
  CreateFulfillmentCommand,
  Customer,
  CustomerDetails,
  DashboardSummary,
  Fulfillment,
  InventoryBatch,
  MultiBatchAllocationCommand,
  MultiBatchAllocationResult,
  OperationalEventLogEntry,
  Order,
  OrderAllocation,
  OrderDetails,
  OrderFilter,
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
  SubstitutionRequest,
  Supplier,
  TriggerConcurrentEventCommand,
  UpdateSubstitutionStatusCommand,
  Warehouse
} from '../models';

export interface FreshFlowSnapshot {
  readonly asOf: string;
  readonly currency: string;
  readonly timezone: string;
  readonly customers: readonly Customer[];
  readonly products: readonly Product[];
  readonly pricingAgreements: readonly PricingAgreement[];
  readonly promotions: readonly Promotion[];
  readonly inventoryBatches: readonly InventoryBatch[];
  readonly orders: readonly Order[];
  readonly allocations: readonly OrderAllocation[];
  readonly fulfillments: readonly Fulfillment[];
  readonly substitutionRequests: readonly SubstitutionRequest[];
  readonly warehouses: readonly Warehouse[];
  readonly suppliers: readonly Supplier[];
  readonly seedPreAllocatedOrderIds: readonly string[];
  readonly events: readonly OperationalEventLogEntry[];
  readonly simulationState: RuntimeSimulationState;
}

export interface FreshFlowApi {
  // Core Reads
  getSnapshot(): Promise<ApiResult<FreshFlowSnapshot>>;
  getDashboard(): Promise<ApiResult<DashboardSummary>>;
  getOrders(filter?: OrderFilter): Promise<ApiResult<Order[]>>;
  getOrderById(id: string): Promise<ApiResult<OrderDetails>>;
  getCustomers(): Promise<ApiResult<Customer[]>>;
  getCustomerById(id: string): Promise<ApiResult<CustomerDetails>>;
  getProducts(): Promise<ApiResult<Product[]>>;
  getPricingAgreements(): Promise<ApiResult<PricingAgreement[]>>;
  getPromotions(): Promise<ApiResult<Promotion[]>>;
  getInventory(): Promise<ApiResult<InventoryBatch[]>>;
  getBatchesForProduct(productId: string): Promise<ApiResult<InventoryBatch[]>>;
  getAllocations(): Promise<ApiResult<OrderAllocation[]>>;
  getFulfillments(): Promise<ApiResult<Fulfillment[]>>;
  getSubstitutions(): Promise<ApiResult<SubstitutionRequest[]>>;
  getWarehouses(): Promise<ApiResult<Warehouse[]>>;
  getSuppliers(): Promise<ApiResult<Supplier[]>>;

  // Core Writes (all atomic & idempotent via operationId)
  reviewOrder(command: ReviewOrderCommand): Promise<ApiResult<Order>>;
  allocate(command: AllocationCommand): Promise<ApiResult<AllocationResult>>;
  allocateMultiple(
    command: MultiBatchAllocationCommand
  ): Promise<ApiResult<MultiBatchAllocationResult>>;
  releaseAllocation(
    command: ReleaseAllocationCommand
  ): Promise<ApiResult<ReleaseAllocationResult>>;
  createFulfillment(
    command: CreateFulfillmentCommand
  ): Promise<ApiResult<Fulfillment>>;
  resolveOrderLine(command: ResolveOrderLineCommand): Promise<ApiResult<Order>>;
  proposeSubstitution(
    command: SubstitutionCommand
  ): Promise<ApiResult<SubstitutionRequest>>;
  updateSubstitutionStatus(
    command: UpdateSubstitutionStatusCommand
  ): Promise<ApiResult<SubstitutionRequest>>;

  // Reset & Deterministic Simulation Controls
  reset(): Promise<ApiResult<void>>;
  getSimulationState(): Promise<ApiResult<RuntimeSimulationState>>;
  setLatencyEnabled(enabled: boolean): void;
  setFailNextWrite(enabled: boolean): void;
  setStaleSearchDelayEnabled(enabled: boolean): void;
  triggerConcurrentInventoryEvent(
    command?: TriggerConcurrentEventCommand
  ): Promise<ApiResult<InventoryBatch>>;
  simulateLivePriceChange(
    command: SimulatePriceChangeCommand
  ): Promise<ApiResult<{ targetId: string; newUnitPrice: number }>>;
}

export const FRESHFLOW_API = new InjectionToken<FreshFlowApi>('FRESHFLOW_API');
