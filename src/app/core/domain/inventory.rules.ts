import {
  BatchEligibilityResult,
  BatchExpiryStatus,
  BatchIneligibilityReason,
  BatchInventoryMetrics,
  Customer,
  ExpiryAlertLevel,
  InventoryBatch,
  InventoryBatchSeed
} from '../models';
import { diffCalendarDays, extractIsoDate } from './date.utils';

export const CRITICAL_EXPIRY_DAYS_THRESHOLD = 2;
export const WARNING_EXPIRY_DAYS_THRESHOLD = 5;

export interface BatchMutationSuccess {
  readonly ok: true;
  readonly batch: InventoryBatch;
  readonly metrics: BatchInventoryMetrics;
}

export interface BatchMutationFailure {
  readonly ok: false;
  readonly code: 'VALIDATION' | 'INSUFFICIENT_STOCK';
  readonly message: string;
}

export type BatchMutationOutcome = BatchMutationSuccess | BatchMutationFailure;

export interface ProposedBatchAllocation {
  readonly batch: InventoryBatch;
  readonly quantity: number;
}

export interface MultiBatchPlanValidation {
  readonly valid: boolean;
  readonly totalRequestedQty: number;
  readonly errors: readonly string[];
}

export type AllocationValidationFailureCode =
  | 'VALIDATION'
  | 'BATCH_INELIGIBLE'
  | 'INSUFFICIENT_STOCK';

export type SingleBatchAllocationValidation =
  | { readonly ok: true; readonly eligibility: BatchEligibilityResult }
  | {
      readonly ok: false;
      readonly code: AllocationValidationFailureCode;
      readonly message: string;
      readonly eligibility: BatchEligibilityResult;
    };

export type VersionCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: 'VERSION_CONFLICT';
      readonly expectedVersion: number;
      readonly currentVersion: number;
      readonly message: string;
    };

/**
 * Pure optimistic-concurrency version check.
 * Phase 2 API contract: MUST be invoked before business validation or state mutation
 * on versioned inventory writes (`allocate`, `releaseAllocation`).
 */
export function checkExpectedVersion(
  entityId: string,
  expectedVersion: number,
  currentVersion: number
): VersionCheckResult {
  if (
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 0 ||
    expectedVersion !== currentVersion
  ) {
    return {
      ok: false,
      code: 'VERSION_CONFLICT',
      expectedVersion,
      currentVersion,
      message: `Version conflict on ${entityId}: expected version ${expectedVersion}, but server is at version ${currentVersion}. Refresh authoritative data before retrying.`
    };
  }
  return { ok: true };
}

/**
 * Hydrates a raw seed batch into an operational batch with explicit `dispatchedQty`.
 */
export function hydrateInventoryBatch(seed: InventoryBatchSeed): InventoryBatch {
  return {
    ...seed,
    dispatchedQty: 0
  };
}

/**
 * Calculates batch inventory metrics and enforces the core arithmetic invariants:
 * - receivedQty, allocatedQty, and dispatchedQty must all be finite and >= 0
 * - receivedQty is immutable historical physical receipt
 * - allocatedQty is currently reserved and not yet dispatched
 * - dispatchedQty is cumulative dispatched stock
 * - availableQty = receivedQty - allocatedQty - dispatchedQty (always finite)
 * - 0 <= availableQty <= receivedQty - allocatedQty
 */
export function calculateBatchMetrics(batch: InventoryBatch): BatchInventoryMetrics {
  const receivedQty = batch.receivedQty;
  const allocatedQty = batch.allocatedQty;
  const dispatchedQty = batch.dispatchedQty;

  let invariantViolation: string | null = null;
  if (!Number.isFinite(receivedQty)) {
    invariantViolation = 'Received quantity must be a finite number.';
  } else if (!Number.isFinite(allocatedQty)) {
    invariantViolation = 'Allocated quantity must be a finite number.';
  } else if (!Number.isFinite(dispatchedQty)) {
    invariantViolation = 'Dispatched quantity must be a finite number.';
  } else if (receivedQty < 0) {
    invariantViolation = 'Received quantity cannot be negative.';
  } else if (allocatedQty < 0) {
    invariantViolation = 'Allocated quantity cannot be negative.';
  } else if (dispatchedQty < 0) {
    invariantViolation = 'Dispatched quantity cannot be negative.';
  }

  const rawAvailable =
    invariantViolation === null ? receivedQty - allocatedQty - dispatchedQty : NaN;

  if (invariantViolation === null) {
    if (!Number.isFinite(rawAvailable)) {
      invariantViolation = 'Calculated available quantity must be a finite number.';
    } else if (rawAvailable < 0) {
      invariantViolation = `Available quantity (${rawAvailable}) cannot be negative.`;
    } else if (rawAvailable > receivedQty - allocatedQty) {
      invariantViolation =
        'Available quantity cannot exceed received quantity minus allocated quantity.';
    }
  }

  const availableQty =
    invariantViolation === null && Number.isFinite(rawAvailable)
      ? rawAvailable
      : Number.isFinite(rawAvailable)
        ? Math.max(0, rawAvailable)
        : 0;

  return {
    batchId: batch.id,
    receivedQty,
    allocatedQty,
    dispatchedQty,
    availableQty,
    isInvariantValid: invariantViolation === null,
    invariantViolation
  };
}

/**
 * Evaluates current expiry visibility for warehouse inventory against `meta.asOf`.
 */
export function evaluateBatchExpiryAsOf(
  batch: InventoryBatch,
  asOfDate: string
): BatchExpiryStatus {
  const normalizedAsOf = extractIsoDate(asOfDate);
  const remainingDaysAsOf = diffCalendarDays(normalizedAsOf, batch.expiryDate);

  let alertLevel: ExpiryAlertLevel;
  let label: string;

  if (remainingDaysAsOf < 0) {
    alertLevel = 'EXPIRED';
    label = `Expired ${Math.abs(remainingDaysAsOf)}d ago`;
  } else if (remainingDaysAsOf === 0) {
    alertLevel = 'CRITICAL';
    label = 'Expires today';
  } else if (remainingDaysAsOf <= CRITICAL_EXPIRY_DAYS_THRESHOLD) {
    alertLevel = 'CRITICAL';
    label = `Expires in ${remainingDaysAsOf}d`;
  } else if (remainingDaysAsOf <= WARNING_EXPIRY_DAYS_THRESHOLD) {
    alertLevel = 'WARNING';
    label = `Expires in ${remainingDaysAsOf}d`;
  } else {
    alertLevel = 'OK';
    label = `${remainingDaysAsOf}d remaining`;
  }

  return {
    batchId: batch.id,
    expiryDate: batch.expiryDate,
    asOfDate: normalizedAsOf,
    remainingDaysAsOf,
    alertLevel,
    label
  };
}

/**
 * Evaluates whether a batch is eligible for a customer order.
 * - Uses `asOfDate` (`meta.asOf`) for current inventory expiry visibility.
 * - Uses `requestedDeliveryDate` to evaluate the customer's `minimumRemainingShelfLifeDays`.
 * Returns exact reasons when ineligible.
 */
export function evaluateBatchEligibility(
  batch: InventoryBatch,
  customer: Customer,
  requestedDeliveryDate: string,
  asOfDate: string
): BatchEligibilityResult {
  const metrics = calculateBatchMetrics(batch);
  const expiryAsOf = evaluateBatchExpiryAsOf(batch, asOfDate);
  const normalizedDelivery = extractIsoDate(requestedDeliveryDate);
  const remainingDaysAtDelivery = diffCalendarDays(normalizedDelivery, batch.expiryDate);
  const requiredMinShelfLifeDays = customer.minimumRemainingShelfLifeDays;
  const reasons: BatchIneligibilityReason[] = [];

  if (batch.status !== 'AVAILABLE') {
    reasons.push({
      code: 'BATCH_NOT_AVAILABLE',
      message: `Batch ${batch.id} has status ${batch.status} and cannot be allocated.`
    });
  }

  if (!metrics.isInvariantValid || metrics.availableQty <= 0) {
    reasons.push({
      code: 'NO_AVAILABLE_STOCK',
      message: `Batch ${batch.id} has no unallocated available stock (${metrics.availableQty} available).`
    });
  }

  if (expiryAsOf.remainingDaysAsOf < 0) {
    reasons.push({
      code: 'EXPIRED_AS_OF_TODAY',
      message: `Batch ${batch.id} already expired on ${batch.expiryDate} (as of ${expiryAsOf.asOfDate}).`
    });
  } else if (remainingDaysAtDelivery < 0) {
    reasons.push({
      code: 'EXPIRED_BY_DELIVERY',
      message: `Batch ${batch.id} expires on ${batch.expiryDate}, which is ${Math.abs(remainingDaysAtDelivery)} day(s) before requested delivery (${normalizedDelivery}).`
    });
  } else if (remainingDaysAtDelivery < requiredMinShelfLifeDays) {
    reasons.push({
      code: 'INSUFFICIENT_SHELF_LIFE',
      message: `Batch ${batch.id} expires on ${batch.expiryDate} (${remainingDaysAtDelivery} day(s) remaining at delivery ${normalizedDelivery}); ${customer.name} requires at least ${requiredMinShelfLifeDays} remaining day(s).`
    });
  }

  return {
    batch,
    metrics,
    expiryAsOf,
    requestedDeliveryDate: normalizedDelivery,
    requiredMinShelfLifeDays,
    remainingDaysAtDelivery,
    eligible: reasons.length === 0,
    reasons,
    fefoRank: null
  };
}

/**
 * Annotates eligible batches with an advisory FEFO (First-Expired-First-Out) rank.
 * FEFO is strictly a recommendation; callers and operators remain free to allocate
 * from any eligible batch.
 */
export function annotateFefoRecommendations(
  evaluations: readonly BatchEligibilityResult[]
): readonly BatchEligibilityResult[] {
  const eligibleSorted = evaluations
    .filter((entry) => entry.eligible)
    .slice()
    .sort((a, b) => {
      const dateCompare = a.batch.expiryDate.localeCompare(b.batch.expiryDate);
      if (dateCompare !== 0) {
        return dateCompare;
      }
      return a.batch.id.localeCompare(b.batch.id);
    });

  const rankByBatchId = new Map<string, number>();
  eligibleSorted.forEach((entry, index) => {
    rankByBatchId.set(entry.batch.id, index + 1);
  });

  return evaluations.map((entry) => ({
    ...entry,
    fefoRank: rankByBatchId.get(entry.batch.id) ?? null
  }));
}

/**
 * Pure atomic allocation transition on a batch.
 * Increases `allocatedQty`, increments `version`, keeps `receivedQty` and `dispatchedQty` immutable.
 */
export function applyAllocationToBatch(
  batch: InventoryBatch,
  quantity: number
): BatchMutationOutcome {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Allocation quantity must be greater than zero.'
    };
  }

  const currentMetrics = calculateBatchMetrics(batch);
  if (!currentMetrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: currentMetrics.invariantViolation ?? 'Invalid batch inventory state.'
    };
  }

  if (quantity > currentMetrics.availableQty) {
    return {
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      message: `Cannot allocate ${quantity} from batch ${batch.id}; only ${currentMetrics.availableQty} available.`
    };
  }

  const updatedBatch: InventoryBatch = {
    ...batch,
    allocatedQty: batch.allocatedQty + quantity,
    version: batch.version + 1
  };

  return {
    ok: true,
    batch: updatedBatch,
    metrics: calculateBatchMetrics(updatedBatch)
  };
}

/**
 * Pure atomic release transition on a batch (un-reserves previously allocated, un-dispatched stock).
 * Rejects already-invalid batches before applying any mutation.
 */
export function applyReleaseToBatch(
  batch: InventoryBatch,
  quantity: number
): BatchMutationOutcome {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Release quantity must be greater than zero.'
    };
  }

  const currentMetrics = calculateBatchMetrics(batch);
  if (!currentMetrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: currentMetrics.invariantViolation ?? 'Invalid batch inventory state.'
    };
  }

  if (quantity > batch.allocatedQty) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: `Cannot release ${quantity} from batch ${batch.id}; only ${batch.allocatedQty} currently allocated.`
    };
  }

  const updatedBatch: InventoryBatch = {
    ...batch,
    allocatedQty: batch.allocatedQty - quantity,
    version: batch.version + 1
  };

  const updatedMetrics = calculateBatchMetrics(updatedBatch);
  if (!updatedMetrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: updatedMetrics.invariantViolation ?? 'Release violated inventory invariant.'
    };
  }

  return {
    ok: true,
    batch: updatedBatch,
    metrics: updatedMetrics
  };
}

/**
 * Pure atomic ledger-backed dispatch transition on a batch.
 * Rejects already-invalid batches before applying any mutation.
 * Transfers `quantity` from `allocatedQty` to `dispatchedQty`, leaving `receivedQty`
 * immutable and `availableQty` unchanged (dispatched stock never becomes available again).
 */
export function applyLedgerDispatchToBatch(
  batch: InventoryBatch,
  quantity: number
): BatchMutationOutcome {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Dispatch quantity must be greater than zero.'
    };
  }

  const currentMetrics = calculateBatchMetrics(batch);
  if (!currentMetrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: currentMetrics.invariantViolation ?? 'Invalid batch inventory state.'
    };
  }

  if (quantity > batch.allocatedQty) {
    return {
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      message: `Cannot dispatch ${quantity} from batch ${batch.id}; only ${batch.allocatedQty} currently allocated.`
    };
  }

  const updatedBatch: InventoryBatch = {
    ...batch,
    allocatedQty: batch.allocatedQty - quantity,
    dispatchedQty: batch.dispatchedQty + quantity,
    version: batch.version + 1
  };

  const metrics = calculateBatchMetrics(updatedBatch);
  if (!metrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: metrics.invariantViolation ?? 'Dispatch violated inventory invariant.'
    };
  }

  return {
    ok: true,
    batch: updatedBatch,
    metrics
  };
}

/**
 * Full single-batch allocation business-rule validator used at the domain/API boundary.
 * Note: Optimistic concurrency (`expectedBatchVersion !== batch.version -> VERSION_CONFLICT`)
 * MUST be checked by the API layer BEFORE invoking this validator.
 *
 * Validates in order:
 * 1. Positive finite quantity and order-line remaining unallocated cap (`VALIDATION`)
 * 2. Inventory arithmetic invariant (`VALIDATION`)
 * 3. Batch status (`AVAILABLE`), expiry, and customer minimum remaining shelf life at
 *    `requestedDeliveryDate` (`BATCH_INELIGIBLE`)
 * 4. Sufficient unallocated `availableQty` (`INSUFFICIENT_STOCK`)
 */
export function validateSingleBatchAllocationRequest(
  batch: InventoryBatch,
  customer: Customer,
  requestedDeliveryDate: string,
  asOfDate: string,
  quantity: number,
  remainingLineCap: number
): SingleBatchAllocationValidation {
  const eligibility = evaluateBatchEligibility(
    batch,
    customer,
    requestedDeliveryDate,
    asOfDate
  );

  if (!Number.isFinite(quantity) || quantity <= 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Allocation quantity must be greater than zero.',
      eligibility
    };
  }

  if (!Number.isFinite(remainingLineCap) || remainingLineCap < 0) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: 'Remaining order-line allocation cap must be a finite non-negative number.',
      eligibility
    };
  }

  if (quantity > remainingLineCap) {
    return {
      ok: false,
      code: 'VALIDATION',
      message: `Requested allocation (${quantity}) exceeds remaining unallocated order-line quantity (${remainingLineCap}).`,
      eligibility
    };
  }

  if (!eligibility.metrics.isInvariantValid) {
    return {
      ok: false,
      code: 'VALIDATION',
      message:
        eligibility.metrics.invariantViolation ??
        `Batch ${batch.id} has an invalid inventory state.`,
      eligibility
    };
  }

  const nonStockIneligibility = eligibility.reasons.filter(
    (r) => r.code !== 'NO_AVAILABLE_STOCK'
  );
  if (nonStockIneligibility.length > 0) {
    return {
      ok: false,
      code: 'BATCH_INELIGIBLE',
      message: nonStockIneligibility.map((r) => r.message).join(' '),
      eligibility
    };
  }

  if (quantity > eligibility.metrics.availableQty) {
    return {
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      message: `Cannot allocate ${quantity} from batch ${batch.id}; only ${eligibility.metrics.availableQty} available.`,
      eligibility
    };
  }

  return { ok: true, eligibility };
}

/**
 * Quantity-and-invariant-only validator for a multi-batch allocation plan on a single order line.
 *
 * Scope boundary (intentional):
 * - Validates positive quantities, batch inventory arithmetic invariants, per-batch
 *   `availableQty` limits, and the order line's `remainingLineCap`.
 * - Does NOT evaluate batch status or customer shelf-life eligibility on its own;
 *   callers and the mock API MUST separately validate each batch with
 *   `validateSingleBatchAllocationRequest` (or `validateEligibleMultiBatchAllocationPlan`)
 *   before committing any allocation.
 */
export function validateMultiBatchAllocationPlan(
  remainingLineCap: number,
  entries: readonly ProposedBatchAllocation[]
): MultiBatchPlanValidation {
  const errors: string[] = [];
  let totalRequestedQty = 0;
  const qtyByBatchId = new Map<string, { batch: InventoryBatch; qty: number }>();

  const isCapValid = Number.isFinite(remainingLineCap) && remainingLineCap >= 0;
  if (!isCapValid) {
    errors.push('Remaining order-line allocation cap must be a finite non-negative number.');
  }

  for (const entry of entries) {
    if (!Number.isFinite(entry.quantity) || entry.quantity <= 0) {
      errors.push(`Allocation for batch ${entry.batch.id} must be greater than zero.`);
      continue;
    }
    totalRequestedQty += entry.quantity;
    const existing = qtyByBatchId.get(entry.batch.id);
    if (existing) {
      existing.qty += entry.quantity;
    } else {
      qtyByBatchId.set(entry.batch.id, { batch: entry.batch, qty: entry.quantity });
    }
  }

  for (const { batch, qty } of qtyByBatchId.values()) {
    const metrics = calculateBatchMetrics(batch);
    if (!metrics.isInvariantValid) {
      errors.push(
        metrics.invariantViolation ?? `Batch ${batch.id} has an invalid inventory state.`
      );
      continue;
    }
    if (qty > metrics.availableQty) {
      errors.push(
        `Requested ${qty} from batch ${batch.id}, but only ${metrics.availableQty} is available.`
      );
    }
  }

  if (isCapValid && totalRequestedQty > remainingLineCap) {
    errors.push(
      `Total planned allocation (${totalRequestedQty}) exceeds remaining unallocated quantity (${remainingLineCap}).`
    );
  }

  return {
    valid: errors.length === 0 && totalRequestedQty > 0,
    totalRequestedQty,
    errors
  };
}

/**
 * Full multi-batch plan validator combining batch status, inventory invariants,
 * customer shelf-life eligibility at `requestedDeliveryDate`, per-batch availability,
 * and order-line remaining cap.
 */
export function validateEligibleMultiBatchAllocationPlan(
  remainingLineCap: number,
  entries: readonly ProposedBatchAllocation[],
  customer: Customer,
  requestedDeliveryDate: string,
  asOfDate: string
): MultiBatchPlanValidation {
  const quantityResult = validateMultiBatchAllocationPlan(remainingLineCap, entries);
  const errors = [...quantityResult.errors];

  const seenBatchIds = new Set<string>();
  for (const entry of entries) {
    if (seenBatchIds.has(entry.batch.id)) {
      continue;
    }
    seenBatchIds.add(entry.batch.id);

    const eligibility = evaluateBatchEligibility(
      entry.batch,
      customer,
      requestedDeliveryDate,
      asOfDate
    );
    const nonStockReasons = eligibility.reasons.filter(
      (r) => r.code !== 'NO_AVAILABLE_STOCK'
    );
    for (const reason of nonStockReasons) {
      errors.push(reason.message);
    }
  }

  return {
    valid: errors.length === 0 && quantityResult.totalRequestedQty > 0,
    totalRequestedQty: quantityResult.totalRequestedQty,
    errors
  };
}
