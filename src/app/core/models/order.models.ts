import { Versioned } from './api.models';
import { CreditExposureSummary, Customer } from './customer.models';
import { PriceSnapshotComparison, Product } from './product.models';

export type OrderStatus =
  | 'PENDING_REVIEW'
  | 'APPROVED'
  | 'PARTIALLY_ALLOCATED'
  | 'ALLOCATED'
  | 'PARTIALLY_FULFILLED'
  | 'FULFILLED'
  | 'ON_HOLD';

export type LineResolutionStatus = 'OPEN' | 'RESOLVED';

export interface OrderItem {
  readonly id: string;
  readonly productId: string;
  /** Immutable originally requested quantity. */
  readonly requestedQty: number;
  /** Immutable unit price captured when the order was created. */
  readonly unitPriceSnapshot: number;
  readonly fulfilledQty?: number;
  readonly resolutionStatus?: LineResolutionStatus;
  readonly resolutionNote?: string;
}

export interface Order extends Versioned {
  readonly id: string;
  readonly customerId: string;
  readonly createdAt: string;
  readonly requestedDeliveryDate: string;
  readonly status: OrderStatus;
  readonly items: readonly OrderItem[];
  /** Authoritative credit reservation attached to the order (distinct from line subtotal). */
  readonly creditReservation: number;
}

export type AllocationProvenance = 'LEDGER' | 'LEGACY_UNKNOWN_BATCH';

/**
 * Separate ledger record for all newly recorded allocations.
 * Never fabricates links for pre-seeded historical commitments.
 */
export interface OrderAllocation {
  readonly id: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly batchId: string;
  /** The product actually allocated (equals proposedProductId when fulfilling an approved substitution). */
  readonly productId: string;
  readonly quantity: number;
  readonly substitutionId: string | null;
  readonly allocatedAt: string;
  readonly operationId: string;
}

export type OrderLineIntegrityCode =
  | 'INVALID_REQUESTED_QTY'
  | 'INVALID_SEED_FULFILLED_QTY'
  | 'INVALID_ALLOCATION_QTY'
  | 'INVALID_FULFILLMENT_QTY'
  | 'INVALID_LEGACY_COMMITMENT_QTY'
  | 'INVALID_SUBSTITUTION_QTY'
  | 'UNMATCHED_ALLOCATION_REFERENCE'
  | 'ALLOCATION_OVER_DISPATCHED'
  | 'OVER_FULFILLED';

export interface OrderLineIntegrityIssue {
  readonly code: OrderLineIntegrityCode;
  readonly message: string;
  readonly recordId?: string;
}

export interface OrderLineProgress {
  readonly orderItemId: string;
  readonly requestedProductId: string;
  readonly effectiveProductId: string;
  /** Immutable originally requested quantity from OrderItem. */
  readonly requestedQty: number;
  /**
   * Authoritative target quantity governing allocation caps, remaining quantity,
   * and line completion. Equals `requestedQty` normally; when an APPROVED
   * substitution exists, equals `priorOriginalFulfilledQty + substitution.proposedQty`
   * (equals `proposedQty` when no original units were dispatched beforehand) while
   * keeping `requestedQty` permanently preserved.
   */
  readonly effectiveTargetQty: number;
  readonly fulfilledQty: number;
  readonly remainingQty: number;
  readonly overFulfilledQty: number;
  readonly isOverFulfilled: boolean;
  readonly ledgerAllocatedQty: number;
  readonly legacyAllocatedQty: number;
  readonly totalActiveAllocatedQty: number;
  readonly unallocatedRemainingQty: number;
  readonly dispatchableLedgerQty: number;
  readonly dispatchableLegacyQty: number;
  readonly resolutionStatus: LineResolutionStatus;
  readonly isNormalComplete: boolean;
  readonly isCompleteOrResolved: boolean;
  readonly hasIntegrityIssues: boolean;
  readonly integrityIssues: readonly OrderLineIntegrityIssue[];
  readonly hasLegacyUnknownProvenance: boolean;
  readonly activeSubstitutionId: string | null;
}

export interface OrderTransitionCheck {
  readonly allowed: boolean;
  readonly from: OrderStatus;
  readonly to: OrderStatus;
  readonly reason: string | null;
}

export type FulfillmentStatus = 'PENDING' | 'DISPATCHED' | 'CANCELLED';

export type FulfillmentLineSource = 'LEDGER_ALLOCATION' | 'LEGACY_ALLOCATION';

export interface FulfillmentItem {
  readonly orderItemId: string;
  readonly productId: string;
  readonly qty: number;
  readonly source?: FulfillmentLineSource;
  /** Null when dispatching a pre-seeded legacy allocation with unknown batch provenance. */
  readonly batchId?: string | null;
  readonly allocationId?: string | null;
  readonly substitutionId?: string | null;
}

export interface Fulfillment {
  readonly id: string;
  readonly orderId: string;
  readonly shipmentNo: number;
  readonly status: FulfillmentStatus;
  readonly dispatchedAt: string;
  readonly items: readonly FulfillmentItem[];
}

export type SubstitutionStatus =
  | 'PENDING_CUSTOMER_APPROVAL'
  | 'APPROVED'
  | 'REJECTED';

export interface SubstitutionRequest {
  readonly id: string;
  readonly orderId: string;
  readonly orderItemId: string;
  readonly requestedProductId: string;
  readonly proposedProductId: string;
  readonly requestedQty: number;
  readonly proposedQty: number;
  readonly status: SubstitutionStatus;
  readonly proposedUnitPrice: number;
  readonly decidedAt?: string;
  readonly decisionNote?: string;
}

export interface SubstitutionEvaluation {
  readonly substitution: SubstitutionRequest;
  readonly requestedProduct: Product;
  readonly proposedProduct: Product;
  readonly originalUnitPriceSnapshot: number;
  readonly originalLineTotal: number;
  readonly proposedLineTotal: number;
  readonly unitPriceDelta: number;
  readonly totalPriceImpact: number;
  readonly isRecommendedSubstitute: boolean;
  readonly warningMessage: string | null;
  readonly isValid: boolean;
  readonly validationErrors: readonly string[];
  readonly canDecideApproval: boolean;
  readonly canAllocateProposedProduct: boolean;
}

export interface OrderDetails {
  readonly order: Order;
  readonly customer: Customer;
  readonly lineSubtotal: number;
  readonly creditExposure: CreditExposureSummary;
  readonly priceComparisons: readonly PriceSnapshotComparison[];
  readonly lineProgress: readonly OrderLineProgress[];
  readonly allocations: readonly OrderAllocation[];
  readonly fulfillments: readonly Fulfillment[];
  readonly substitutions: readonly SubstitutionRequest[];
}
