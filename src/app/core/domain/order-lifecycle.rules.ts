import {
  Fulfillment,
  FulfillmentItem,
  FulfillmentLineSource,
  FulfillmentStatus,
  LineResolutionStatus,
  Order,
  OrderAllocation,
  OrderItem,
  OrderLineIntegrityIssue,
  OrderLineProgress,
  OrderStatus,
  OrderTransitionCheck,
  SubstitutionRequest
} from '../models';
import { validateNonNegativeQuantity, validatePositiveQuantity } from './quantity.utils';

/**
 * Explicit permitted state transitions for FreshFlow orders.
 * Seed statuses (`PENDING_REVIEW`, `ALLOCATED`, `PARTIALLY_FULFILLED`, `ON_HOLD`)
 * are preserved; `APPROVED`, `PARTIALLY_ALLOCATED`, and `FULFILLED` represent
 * implemented workflow transitions.
 */
export const ALLOWED_ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING_REVIEW: ['APPROVED', 'ON_HOLD'],
  ON_HOLD: ['APPROVED'],
  APPROVED: ['PARTIALLY_ALLOCATED', 'ALLOCATED', 'ON_HOLD'],
  PARTIALLY_ALLOCATED: ['APPROVED', 'PARTIALLY_ALLOCATED', 'ALLOCATED', 'PARTIALLY_FULFILLED'],
  ALLOCATED: ['PARTIALLY_ALLOCATED', 'PARTIALLY_FULFILLED', 'FULFILLED'],
  PARTIALLY_FULFILLED: ['PARTIALLY_FULFILLED', 'FULFILLED'],
  FULFILLED: []
};

export function canTransitionOrderStatus(
  from: OrderStatus,
  to: OrderStatus
): OrderTransitionCheck {
  if (from === to && (from === 'PARTIALLY_ALLOCATED' || from === 'PARTIALLY_FULFILLED')) {
    return { allowed: true, from, to, reason: null };
  }

  const allowedTargets = ALLOWED_ORDER_TRANSITIONS[from];
  if (allowedTargets.includes(to)) {
    return { allowed: true, from, to, reason: null };
  }

  return {
    allowed: false,
    from,
    to,
    reason: `Order cannot transition directly from ${from} to ${to}.`
  };
}

/**
 * Fulfillment statuses that represent stock physically dispatched from inventory.
 * Non-dispatched statuses (`PENDING`, `CANCELLED`) must never reduce remaining
 * order-line quantities or active commitments.
 */
export const DISPATCHED_FULFILLMENT_STATUSES: ReadonlySet<FulfillmentStatus> =
  new Set<FulfillmentStatus>(['DISPATCHED']);

export function isFulfillmentDispatched(fulfillment: Fulfillment): boolean {
  return DISPATCHED_FULFILLMENT_STATUSES.has(fulfillment.status);
}

/**
 * Resolves the authoritative commitment source for a fulfillment item:
 * - Explicit `item.source` (`LEDGER_ALLOCATION` or `LEGACY_ALLOCATION`) always takes precedence.
 * - Backward-compatibility fallback when `item.source` is `undefined`:
 *   - If a non-empty `allocationId` is present, classify as `LEDGER_ALLOCATION` so a
 *     ledger-backed fulfillment is never accidentally misclassified as legacy.
 *   - Otherwise (historical/seed records without `source` or `allocationId`), classify
 *     as `LEGACY_ALLOCATION`.
 */
export function resolveFulfillmentItemSource(
  item: FulfillmentItem
): FulfillmentLineSource {
  if (item.source === 'LEDGER_ALLOCATION' || item.source === 'LEGACY_ALLOCATION') {
    return item.source;
  }
  if (typeof item.allocationId === 'string' && item.allocationId.trim().length > 0) {
    return 'LEDGER_ALLOCATION';
  }
  return 'LEGACY_ALLOCATION';
}

export interface RemainingLegacyAllocationResult {
  readonly remainingLegacyQty: number;
  readonly dispatchedLegacyQty: number;
  readonly valid: boolean;
  readonly integrityIssues: readonly OrderLineIntegrityIssue[];
}

/**
 * Computes how much historical (unknown-batch-provenance) allocation remains on an
 * order item given its initial legacy commitment and physically dispatched
 * legacy-sourced fulfillments.
 * Distinguishes valid `0` from invalid (`NaN`, `Infinity`, `-Infinity`, negative, missing)
 * quantities and exposes integrity issues explicitly without silently discarding corruption.
 */
export function computeRemainingLegacyAllocation(
  initialLegacyCommitmentQty: number,
  orderItemId: string,
  fulfillments: readonly Fulfillment[]
): RemainingLegacyAllocationResult {
  const integrityIssues: OrderLineIntegrityIssue[] = [];
  const initialCheck = validateNonNegativeQuantity(
    initialLegacyCommitmentQty,
    `Initial legacy commitment for ${orderItemId}`
  );

  let validInitialLegacy = 0;
  if (!initialCheck.valid) {
    integrityIssues.push({
      code: 'INVALID_LEGACY_COMMITMENT_QTY',
      recordId: orderItemId,
      message: initialCheck.reason
    });
  } else {
    validInitialLegacy = initialCheck.value;
  }

  let dispatchedLegacyQty = 0;

  for (const ful of fulfillments) {
    if (!isFulfillmentDispatched(ful)) {
      continue;
    }

    for (const fi of ful.items) {
      if (fi.orderItemId !== orderItemId) {
        continue;
      }
      if (resolveFulfillmentItemSource(fi) !== 'LEGACY_ALLOCATION') {
        continue;
      }

      const qtyCheck = validateNonNegativeQuantity(
        fi.qty,
        `Legacy fulfillment ${ful.id} quantity for line ${orderItemId}`
      );
      if (!qtyCheck.valid) {
        integrityIssues.push({
          code: 'INVALID_FULFILLMENT_QTY',
          recordId: ful.id,
          message: qtyCheck.reason
        });
        continue;
      }

      dispatchedLegacyQty += qtyCheck.value;
    }
  }

  const remainingLegacyQty = Math.max(0, validInitialLegacy - dispatchedLegacyQty);

  return {
    remainingLegacyQty,
    dispatchedLegacyQty,
    valid: integrityIssues.length === 0,
    integrityIssues
  };
}

export interface RemainingLedgerAllocationSummary {
  readonly totalRemainingLedgerQty: number;
  readonly dispatchedLedgerQty: number;
  readonly remainingByAllocationId: ReadonlyMap<string, number>;
  readonly valid: boolean;
  readonly integrityIssues: readonly OrderLineIntegrityIssue[];
}

/**
 * Computes remaining active (un-dispatched) ledger-backed allocation quantities for
 * an order line by reconciling ledger allocation records against physically
 * dispatched `LEDGER_ALLOCATION` fulfillment items.
 * - Ignores non-dispatched (`PENDING`, `CANCELLED`) fulfillment records.
 * - Validates allocation and fulfillment quantities explicitly (distinguishing valid `0`
 *   from `NaN`, `Infinity`, `-Infinity`, negative, or missing values).
 * - Matches fulfillment items strictly by `allocationId` so each ledger fulfillment
 *   reduces only its corresponding ledger allocation and is deducted exactly once.
 * - Exposes missing or unknown `allocationId` references and per-allocation over-dispatch
 *   as explicit integrity issues rather than silently draining other allocations.
 * - Completely isolated from `LEGACY_ALLOCATION` fulfillments.
 */
export function computeRemainingLedgerAllocation(
  orderItemId: string,
  orderAllocations: readonly OrderAllocation[],
  fulfillments: readonly Fulfillment[]
): RemainingLedgerAllocationSummary {
  const integrityIssues: OrderLineIntegrityIssue[] = [];

  const itemAllocations = orderAllocations
    .filter((alloc) => alloc.orderItemId === orderItemId)
    .slice()
    .sort((a, b) => {
      const timeCompare = a.allocatedAt.localeCompare(b.allocatedAt);
      return timeCompare !== 0 ? timeCompare : a.id.localeCompare(b.id);
    });

  const remainingByAllocationId = new Map<string, number>();
  for (const alloc of itemAllocations) {
    const qtyCheck = validateNonNegativeQuantity(
      alloc.quantity,
      `Allocation ${alloc.id} quantity for line ${orderItemId}`
    );

    if (!qtyCheck.valid) {
      integrityIssues.push({
        code: 'INVALID_ALLOCATION_QTY',
        recordId: alloc.id,
        message: qtyCheck.reason
      });
      if (!remainingByAllocationId.has(alloc.id)) {
        remainingByAllocationId.set(alloc.id, 0);
      }
      continue;
    }

    const prev = remainingByAllocationId.get(alloc.id) ?? 0;
    remainingByAllocationId.set(alloc.id, prev + qtyCheck.value);
  }

  let dispatchedLedgerQty = 0;

  for (const ful of fulfillments) {
    if (!isFulfillmentDispatched(ful)) {
      continue;
    }

    for (const fi of ful.items) {
      if (fi.orderItemId !== orderItemId) {
        continue;
      }
      if (resolveFulfillmentItemSource(fi) !== 'LEDGER_ALLOCATION') {
        continue;
      }

      const qtyCheck = validateNonNegativeQuantity(
        fi.qty,
        `Ledger fulfillment ${ful.id} quantity for line ${orderItemId}`
      );
      if (!qtyCheck.valid) {
        integrityIssues.push({
          code: 'INVALID_FULFILLMENT_QTY',
          recordId: ful.id,
          message: qtyCheck.reason
        });
        continue;
      }

      dispatchedLedgerQty += qtyCheck.value;

      const allocationRef =
        typeof fi.allocationId === 'string' ? fi.allocationId.trim() : '';
      if (allocationRef.length === 0 || !remainingByAllocationId.has(allocationRef)) {
        integrityIssues.push({
          code: 'UNMATCHED_ALLOCATION_REFERENCE',
          recordId: ful.id,
          message:
            allocationRef.length === 0
              ? `Ledger fulfillment ${ful.id} for line ${orderItemId} is missing an allocationId reference.`
              : `Ledger fulfillment ${ful.id} for line ${orderItemId} references unknown allocation "${allocationRef}".`
        });
        continue;
      }

      const current = remainingByAllocationId.get(allocationRef) ?? 0;
      if (qtyCheck.value > current) {
        integrityIssues.push({
          code: 'ALLOCATION_OVER_DISPATCHED',
          recordId: ful.id,
          message: `Ledger fulfillment ${ful.id} dispatched ${qtyCheck.value} from allocation ${allocationRef}, exceeding its remaining balance (${current}).`
        });
        remainingByAllocationId.set(allocationRef, 0);
      } else {
        remainingByAllocationId.set(allocationRef, current - qtyCheck.value);
      }
    }
  }

  let totalRemainingLedgerQty = 0;
  for (const remaining of remainingByAllocationId.values()) {
    totalRemainingLedgerQty += remaining;
  }

  return {
    totalRemainingLedgerQty,
    dispatchedLedgerQty,
    remainingByAllocationId,
    valid: integrityIssues.length === 0,
    integrityIssues
  };
}

/**
 * Deterministic priority when both ledger-backed and legacy unknown-provenance
 * allocations exist on the same order line.
 * Ledger-backed allocations are dispatched first because they carry exact batch
 * provenance for atomic `allocatedQty -> dispatchedQty` reconciliation; remaining
 * dispatchable capacity is then satisfied from legacy commitments.
 */
export const DISPATCH_SOURCE_PRIORITY = 'LEDGER_FIRST' as const;

export interface LedgerAllocationOverlapCheck {
  readonly allowed: boolean;
  readonly remainingUnallocatedCap: number;
  readonly reason: string | null;
}

/**
 * Domain guard preventing new ledger allocations from overlapping existing
 * legacy commitments (or existing ledger allocations), and blocking further
 * allocation when the order line is over-fulfilled or has data-integrity issues.
 *
 * API enforcement contract (Phase 2):
 * `MockFreshFlowApiService.allocate()` MUST invoke this guard against the
 * authoritative `OrderLineProgress` before creating any ledger allocation.
 * When `allowed === false`, the API MUST return a `VALIDATION` failure and
 * MUST NOT mutate any batch, ledger, or order state.
 */
export function validateNewLedgerAllocationForLine(
  lineProgress: OrderLineProgress,
  requestedQty: number
): LedgerAllocationOverlapCheck {
  const qtyCheck = validatePositiveQuantity(requestedQty, 'Allocation quantity');
  if (!qtyCheck.valid) {
    return {
      allowed: false,
      remainingUnallocatedCap: lineProgress.unallocatedRemainingQty,
      reason: qtyCheck.reason
    };
  }

  if (lineProgress.isOverFulfilled) {
    return {
      allowed: false,
      remainingUnallocatedCap: 0,
      reason: `Order line ${lineProgress.orderItemId} is over-fulfilled (${lineProgress.fulfilledQty}/${lineProgress.requestedQty}; excess ${lineProgress.overFulfilledQty}) and cannot receive new allocations until resolved.`
    };
  }

  if (lineProgress.hasIntegrityIssues) {
    return {
      allowed: false,
      remainingUnallocatedCap: 0,
      reason: `Order line ${lineProgress.orderItemId} has unresolved data-integrity issues and cannot receive new allocations: ${lineProgress.integrityIssues.map((i) => i.message).join(' ')}`
    };
  }

  if (lineProgress.resolutionStatus === 'RESOLVED') {
    return {
      allowed: false,
      remainingUnallocatedCap: 0,
      reason: `Order line ${lineProgress.orderItemId} is already explicitly resolved and cannot receive new allocations.`
    };
  }

  if (lineProgress.unallocatedRemainingQty <= 0) {
    const reason =
      lineProgress.legacyAllocatedQty > 0
        ? `Order line ${lineProgress.orderItemId} is already covered by existing legacy allocation (${lineProgress.legacyAllocatedQty}); new overlapping ledger allocations are rejected.`
        : `Order line ${lineProgress.orderItemId} has no remaining unallocated quantity.`;
    return {
      allowed: false,
      remainingUnallocatedCap: 0,
      reason
    };
  }

  if (qtyCheck.value > lineProgress.unallocatedRemainingQty) {
    return {
      allowed: false,
      remainingUnallocatedCap: lineProgress.unallocatedRemainingQty,
      reason: `Requested allocation (${qtyCheck.value}) exceeds remaining unallocated quantity (${lineProgress.unallocatedRemainingQty}). Existing commitments (legacy: ${lineProgress.legacyAllocatedQty}, ledger: ${lineProgress.ledgerAllocatedQty}) cannot be overlapped.`
    };
  }

  return {
    allowed: true,
    remainingUnallocatedCap: lineProgress.unallocatedRemainingQty,
    reason: null
  };
}

export interface LineDispatchGuardCheck {
  readonly allowed: boolean;
  readonly maxDispatchableQty: number;
  readonly reason: string | null;
}

/**
 * Domain guard for creating a new shipment item against an order line.
 * Blocks further dispatch when the line is over-fulfilled, has integrity issues,
 * or the requested quantity exceeds source-specific dispatchable commitments.
 */
export function validateNewDispatchForLine(
  lineProgress: OrderLineProgress,
  source: FulfillmentLineSource,
  requestedQty: number
): LineDispatchGuardCheck {
  const maxDispatchableQty =
    source === 'LEDGER_ALLOCATION'
      ? lineProgress.dispatchableLedgerQty
      : lineProgress.dispatchableLegacyQty;

  const qtyCheck = validatePositiveQuantity(requestedQty, 'Dispatch quantity');
  if (!qtyCheck.valid) {
    return {
      allowed: false,
      maxDispatchableQty,
      reason: qtyCheck.reason
    };
  }

  if (lineProgress.isOverFulfilled) {
    return {
      allowed: false,
      maxDispatchableQty: 0,
      reason: `Order line ${lineProgress.orderItemId} is over-fulfilled (${lineProgress.fulfilledQty}/${lineProgress.requestedQty}) and cannot be dispatched further until reconciled.`
    };
  }

  if (lineProgress.hasIntegrityIssues) {
    return {
      allowed: false,
      maxDispatchableQty: 0,
      reason: `Order line ${lineProgress.orderItemId} has data-integrity issues and cannot be dispatched until resolved.`
    };
  }

  if (qtyCheck.value > maxDispatchableQty) {
    return {
      allowed: false,
      maxDispatchableQty,
      reason: `Requested ${source} dispatch (${qtyCheck.value}) exceeds dispatchable balance (${maxDispatchableQty}) for line ${lineProgress.orderItemId}.`
    };
  }

  return {
    allowed: true,
    maxDispatchableQty,
    reason: null
  };
}

/**
 * Derives full fulfillment, allocation, over-fulfillment, and integrity state for an order line.
 * - Preserves `item.requestedQty` permanently.
 * - Reconciles ledger-backed allocations against dispatched `LEDGER_ALLOCATION` fulfillments
 *   independently from legacy commitments reconciled against dispatched `LEGACY_ALLOCATION`
 *   fulfillments, ensuring each dispatched quantity is deducted exactly once.
 * - Detects and exposes invalid quantities, unmatched allocation references, and over-fulfillment
 *   explicitly without silently coercing corrupted records to zero or silently marking lines complete.
 * - Fails closed when integrity issues or over-fulfillment exist: blocks accidental additional
 *   allocation (`unallocatedRemainingQty = 0`), dispatch (`dispatchable* = 0`), and order completion.
 */
export function deriveOrderLineProgress(
  order: Order,
  item: OrderItem,
  orderAllocations: readonly OrderAllocation[],
  orderFulfillments: readonly Fulfillment[],
  orderSubstitutions: readonly SubstitutionRequest[],
  seedPreAllocatedOrderIds?: ReadonlySet<string>,
  legacyCommitmentOverrides?: ReadonlyMap<string, number>
): OrderLineProgress {
  const integrityIssues: OrderLineIntegrityIssue[] = [];

  const requestedCheck = validateNonNegativeQuantity(
    item.requestedQty,
    `Requested quantity for line ${item.id}`
  );
  const safeRequestedQty = requestedCheck.valid ? requestedCheck.value : 0;
  if (!requestedCheck.valid) {
    integrityIssues.push({
      code: 'INVALID_REQUESTED_QTY',
      recordId: item.id,
      message: requestedCheck.reason
    });
  }

  let validSeedFulfilledQty = 0;
  if (item.fulfilledQty !== undefined) {
    const seedFulfilledCheck = validateNonNegativeQuantity(
      item.fulfilledQty,
      `Stored fulfilled quantity for line ${item.id}`
    );
    if (!seedFulfilledCheck.valid) {
      integrityIssues.push({
        code: 'INVALID_SEED_FULFILLED_QTY',
        recordId: item.id,
        message: seedFulfilledCheck.reason
      });
    } else {
      validSeedFulfilledQty = seedFulfilledCheck.value;
    }
  }

  const dispatchedFulfillments = orderFulfillments.filter(isFulfillmentDispatched);

  const ledgerSummary = computeRemainingLedgerAllocation(
    item.id,
    orderAllocations,
    dispatchedFulfillments
  );
  integrityIssues.push(...ledgerSummary.integrityIssues);

  const hasAnyLedgerRecordsForItem = orderAllocations.some(
    (alloc) => alloc.orderItemId === item.id
  );
  const isPreSeededAllocated = seedPreAllocatedOrderIds
    ? seedPreAllocatedOrderIds.has(order.id)
    : order.status === 'ALLOCATED' && !hasAnyLedgerRecordsForItem;

  let initialLegacyCommitmentQty = 0;
  if (legacyCommitmentOverrides?.has(item.id)) {
    const overrideRaw = legacyCommitmentOverrides.get(item.id);
    const overrideCheck = validateNonNegativeQuantity(
      overrideRaw,
      `Legacy commitment override for line ${item.id}`
    );
    if (!overrideCheck.valid) {
      integrityIssues.push({
        code: 'INVALID_LEGACY_COMMITMENT_QTY',
        recordId: item.id,
        message: overrideCheck.reason
      });
    } else {
      initialLegacyCommitmentQty = Math.min(safeRequestedQty, overrideCheck.value);
    }
  } else if (isPreSeededAllocated) {
    initialLegacyCommitmentQty = safeRequestedQty;
  }

  const legacySummary = computeRemainingLegacyAllocation(
    initialLegacyCommitmentQty,
    item.id,
    dispatchedFulfillments
  );
  integrityIssues.push(...legacySummary.integrityIssues);

  // Every valid dispatched fulfillment item is partitioned into either ledger or legacy
  // (mutually exclusive), so each dispatched quantity is counted exactly once.
  const shipmentFulfilledQty =
    ledgerSummary.dispatchedLedgerQty + legacySummary.dispatchedLegacyQty;
  const fulfilledQty = Math.max(validSeedFulfilledQty, shipmentFulfilledQty);

  const approvedSubstitution =
    orderSubstitutions.find(
      (sub) => sub.orderItemId === item.id && sub.status === 'APPROVED'
    ) ?? null;

  // Approved substitution quantity rule:
  // Original `item.requestedQty` is permanently preserved. When an APPROVED
  // substitution exists, the operational target quantity (`effectiveTargetQty`)
  // equals `priorOriginalFulfilledQty + approvedSubstitution.proposedQty`
  // (which equals `proposedQty` when zero original units were dispatched beforehand).
  let effectiveTargetQty = safeRequestedQty;
  let hasValidEffectiveTarget = requestedCheck.valid;

  if (approvedSubstitution) {
    const proposedQtyCheck = validatePositiveQuantity(
      approvedSubstitution.proposedQty,
      `Approved substitution ${approvedSubstitution.id} proposed quantity for line ${item.id}`
    );
    if (!proposedQtyCheck.valid) {
      hasValidEffectiveTarget = false;
      integrityIssues.push({
        code: 'INVALID_SUBSTITUTION_QTY',
        recordId: approvedSubstitution.id,
        message: proposedQtyCheck.reason
      });
    } else {
      let dispatchedSubstitutedQty = 0;
      for (const ful of dispatchedFulfillments) {
        for (const fi of ful.items) {
          if (fi.orderItemId !== item.id) {
            continue;
          }
          const isSubItem =
            fi.substitutionId === approvedSubstitution.id ||
            fi.productId === approvedSubstitution.proposedProductId;
          if (!isSubItem) {
            continue;
          }
          const fiQtyCheck = validateNonNegativeQuantity(
            fi.qty,
            `Substituted fulfillment ${ful.id} quantity`
          );
          if (fiQtyCheck.valid) {
            dispatchedSubstitutedQty += fiQtyCheck.value;
          }
        }
      }
      const priorOriginalFulfilledQty = Math.max(0, fulfilledQty - dispatchedSubstitutedQty);
      effectiveTargetQty = priorOriginalFulfilledQty + proposedQtyCheck.value;
    }
  }

  const remainingQty = Math.max(0, effectiveTargetQty - fulfilledQty);
  const overFulfilledQty =
    hasValidEffectiveTarget && fulfilledQty > effectiveTargetQty
      ? fulfilledQty - effectiveTargetQty
      : 0;
  const isOverFulfilled = overFulfilledQty > 0;

  if (isOverFulfilled) {
    integrityIssues.push({
      code: 'OVER_FULFILLED',
      recordId: item.id,
      message: `Order line ${item.id} is over-fulfilled: ${fulfilledQty} physically dispatched against target ${effectiveTargetQty} (originally requested ${safeRequestedQty}; excess ${overFulfilledQty}).`
    });
  }

  // Active commitments are reconciled from their respective sources and defensively
  // bounded by remainingQty under LEDGER_FIRST priority.
  const ledgerAllocatedQty = Math.min(remainingQty, ledgerSummary.totalRemainingLedgerQty);
  const legacyAllocatedQty = Math.min(
    Math.max(0, remainingQty - ledgerAllocatedQty),
    legacySummary.remainingLegacyQty
  );
  const totalActiveAllocatedQty = ledgerAllocatedQty + legacyAllocatedQty;

  const hasIntegrityIssues = integrityIssues.length > 0;

  // Fail closed when corrupted data or over-fulfillment exists so no accidental
  // additional allocation, dispatch, or silent completion can occur.
  const unallocatedRemainingQty = hasIntegrityIssues
    ? 0
    : Math.max(0, remainingQty - totalActiveAllocatedQty);
  const dispatchableLedgerQty = hasIntegrityIssues ? 0 : ledgerAllocatedQty;
  const dispatchableLegacyQty = hasIntegrityIssues ? 0 : legacyAllocatedQty;

  const resolutionStatus: LineResolutionStatus = item.resolutionStatus ?? 'OPEN';
  const isNormalComplete =
    !hasIntegrityIssues && !isOverFulfilled && remainingQty === 0;
  const isCompleteOrResolved =
    !hasIntegrityIssues &&
    !isOverFulfilled &&
    (remainingQty === 0 || resolutionStatus === 'RESOLVED');

  return {
    orderItemId: item.id,
    requestedProductId: item.productId,
    effectiveProductId: approvedSubstitution
      ? approvedSubstitution.proposedProductId
      : item.productId,
    requestedQty: safeRequestedQty,
    effectiveTargetQty,
    fulfilledQty,
    remainingQty,
    overFulfilledQty,
    isOverFulfilled,
    ledgerAllocatedQty,
    legacyAllocatedQty,
    totalActiveAllocatedQty,
    unallocatedRemainingQty,
    dispatchableLedgerQty,
    dispatchableLegacyQty,
    resolutionStatus,
    isNormalComplete,
    isCompleteOrResolved,
    hasIntegrityIssues,
    integrityIssues,
    hasLegacyUnknownProvenance: legacyAllocatedQty > 0,
    activeSubstitutionId: approvedSubstitution?.id ?? null
  };
}

export function deriveAllOrderLineProgress(
  order: Order,
  orderAllocations: readonly OrderAllocation[],
  orderFulfillments: readonly Fulfillment[],
  orderSubstitutions: readonly SubstitutionRequest[],
  seedPreAllocatedOrderIds?: ReadonlySet<string>,
  legacyCommitmentOverrides?: ReadonlyMap<string, number>
): readonly OrderLineProgress[] {
  return order.items.map((item) =>
    deriveOrderLineProgress(
      order,
      item,
      orderAllocations,
      orderFulfillments,
      orderSubstitutions,
      seedPreAllocatedOrderIds,
      legacyCommitmentOverrides
    )
  );
}

/**
 * Checks whether an order is eligible to transition to `FULFILLED`.
 * Strictly requires every order line to have zero integrity issues, zero over-fulfillment,
 * and either `remainingQty === 0` or explicit `RESOLVED` status.
 */
export function canMarkOrderFulfilled(lineProgresses: readonly OrderLineProgress[]): boolean {
  return (
    lineProgresses.length > 0 &&
    lineProgresses.every(
      (line) =>
        !line.hasIntegrityIssues &&
        !line.isOverFulfilled &&
        line.isCompleteOrResolved
    )
  );
}

/**
 * Derives the target order status after an allocation or release mutation.
 * Never marks an order complete or fully allocated when integrity issues exist.
 */
export function deriveOrderStatusAfterAllocationChange(
  currentStatus: OrderStatus,
  lineProgresses: readonly OrderLineProgress[]
): OrderStatus {
  const hasAnyIntegrityIssue = lineProgresses.some(
    (line) => line.hasIntegrityIssues || line.isOverFulfilled
  );
  if (hasAnyIntegrityIssue) {
    const anyFulfilled = lineProgresses.some((line) => line.fulfilledQty > 0);
    return anyFulfilled ? 'PARTIALLY_FULFILLED' : currentStatus;
  }

  if (currentStatus === 'PARTIALLY_FULFILLED') {
    return canMarkOrderFulfilled(lineProgresses) ? 'FULFILLED' : 'PARTIALLY_FULFILLED';
  }

  if (currentStatus === 'FULFILLED') {
    return 'FULFILLED';
  }

  const anyFulfilled = lineProgresses.some((line) => line.fulfilledQty > 0);
  if (anyFulfilled) {
    return canMarkOrderFulfilled(lineProgresses) ? 'FULFILLED' : 'PARTIALLY_FULFILLED';
  }

  const allLinesCovered = lineProgresses.every(
    (line) => line.unallocatedRemainingQty === 0
  );
  const anyAllocated = lineProgresses.some((line) => line.totalActiveAllocatedQty > 0);

  if (allLinesCovered && anyAllocated) {
    return 'ALLOCATED';
  }
  if (anyAllocated) {
    return 'PARTIALLY_ALLOCATED';
  }
  return 'APPROVED';
}

/**
 * Derives the target order status after a shipment dispatch or line resolution.
 * Partial shipment NEVER marks an order complete while any unresolved remaining
 * quantity exists, and over-fulfilled or integrity-compromised lines NEVER mark
 * an order `FULFILLED`.
 */
export function deriveOrderStatusAfterFulfillmentOrResolution(
  currentStatus: OrderStatus,
  lineProgresses: readonly OrderLineProgress[]
): OrderStatus {
  if (canMarkOrderFulfilled(lineProgresses)) {
    return 'FULFILLED';
  }

  const anyFulfilled = lineProgresses.some((line) => line.fulfilledQty > 0);
  if (anyFulfilled) {
    return 'PARTIALLY_FULFILLED';
  }

  return currentStatus;
}
