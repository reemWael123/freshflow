import { Versioned } from './api.models';

export type BatchStatus = 'AVAILABLE' | 'QUARANTINED' | 'EXPIRED' | 'DEPLETED';

export interface Warehouse {
  readonly id: string;
  readonly name: string;
}

export interface Supplier {
  readonly id: string;
  readonly name: string;
}

/**
 * Raw batch shape as supplied in seed-data.json.
 */
export interface InventoryBatchSeed extends Versioned {
  readonly id: string;
  readonly productId: string;
  readonly supplierId: string;
  readonly warehouseId: string;
  readonly receivedQty: number;
  readonly allocatedQty: number;
  readonly expiryDate: string;
  readonly receivedDate: string;
  readonly status: BatchStatus;
}

/**
 * Operational inventory batch tracked by the application.
 * - `receivedQty` is immutable historical physical receipt.
 * - `allocatedQty` is currently reserved and not yet dispatched.
 * - `dispatchedQty` is cumulative stock dispatched from this batch.
 * - `availableQty` is derived as `receivedQty - allocatedQty - dispatchedQty`.
 */
export interface InventoryBatch extends InventoryBatchSeed {
  readonly dispatchedQty: number;
}

export interface BatchInventoryMetrics {
  readonly batchId: string;
  readonly receivedQty: number;
  readonly allocatedQty: number;
  readonly dispatchedQty: number;
  readonly availableQty: number;
  readonly isInvariantValid: boolean;
  readonly invariantViolation: string | null;
}

export type ExpiryAlertLevel = 'EXPIRED' | 'CRITICAL' | 'WARNING' | 'OK';

export interface BatchExpiryStatus {
  readonly batchId: string;
  readonly expiryDate: string;
  readonly asOfDate: string;
  readonly remainingDaysAsOf: number;
  readonly alertLevel: ExpiryAlertLevel;
  readonly label: string;
}

export type BatchIneligibilityCode =
  | 'BATCH_NOT_AVAILABLE'
  | 'NO_AVAILABLE_STOCK'
  | 'EXPIRED_AS_OF_TODAY'
  | 'EXPIRED_BY_DELIVERY'
  | 'INSUFFICIENT_SHELF_LIFE';

export interface BatchIneligibilityReason {
  readonly code: BatchIneligibilityCode;
  readonly message: string;
}

export interface BatchEligibilityResult {
  readonly batch: InventoryBatch;
  readonly metrics: BatchInventoryMetrics;
  readonly expiryAsOf: BatchExpiryStatus;
  readonly requestedDeliveryDate: string;
  readonly requiredMinShelfLifeDays: number;
  readonly remainingDaysAtDelivery: number;
  readonly eligible: boolean;
  readonly reasons: readonly BatchIneligibilityReason[];
  readonly fefoRank: number | null;
}
