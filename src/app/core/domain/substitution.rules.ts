import {
  OrderItem,
  Product,
  SubstitutionEvaluation,
  SubstitutionRequest,
  SubstitutionStatus
} from '../models';
import { roundCurrency } from './pricing.rules';
import { validateNonNegativeQuantity, validatePositiveQuantity } from './quantity.utils';

export const ALLOWED_SUBSTITUTION_TRANSITIONS: Readonly<
  Record<SubstitutionStatus, readonly SubstitutionStatus[]>
> = {
  PENDING_CUSTOMER_APPROVAL: ['APPROVED', 'REJECTED'],
  APPROVED: [],
  REJECTED: []
};

export function canTransitionSubstitutionStatus(
  from: SubstitutionStatus,
  to: SubstitutionStatus
): boolean {
  return ALLOWED_SUBSTITUTION_TRANSITIONS[from].includes(to);
}

/**
 * Evaluates a substitution request without ever mutating or overwriting the
 * original order item's requested product, quantity, or price snapshot.
 * Treats `requestedProduct.substitutableWith` as recommended pairs rather than
 * a hard whitelist, surfacing a clear warning for non-recommended substitutes (e.g. SUB-001).
 * Validates numeric quantities and prices explicitly and fails closed on invalid inputs.
 */
export function evaluateSubstitution(
  substitution: SubstitutionRequest,
  orderItem: OrderItem,
  requestedProduct: Product,
  proposedProduct: Product
): SubstitutionEvaluation {
  const isRecommendedSubstitute = requestedProduct.substitutableWith.includes(
    proposedProduct.id
  );

  const validationErrors: string[] = [];

  const reqQtyCheck = validatePositiveQuantity(
    substitution.requestedQty,
    `Substitution ${substitution.id} requested quantity`
  );
  if (!reqQtyCheck.valid) {
    validationErrors.push(reqQtyCheck.reason);
  }

  const propQtyCheck = validatePositiveQuantity(
    substitution.proposedQty,
    `Substitution ${substitution.id} proposed quantity`
  );
  if (!propQtyCheck.valid) {
    validationErrors.push(propQtyCheck.reason);
  }

  const propPriceCheck = validateNonNegativeQuantity(
    substitution.proposedUnitPrice,
    `Substitution ${substitution.id} proposed unit price`
  );
  if (!propPriceCheck.valid) {
    validationErrors.push(propPriceCheck.reason);
  }

  const snapshotPriceCheck = validateNonNegativeQuantity(
    orderItem.unitPriceSnapshot,
    `Order item ${orderItem.id} unit price snapshot`
  );
  if (!snapshotPriceCheck.valid) {
    validationErrors.push(snapshotPriceCheck.reason);
  }

  const isValid = validationErrors.length === 0;
  const originalUnitPriceSnapshot = snapshotPriceCheck.valid ? snapshotPriceCheck.value : 0;
  const originalLineTotal = isValid
    ? roundCurrency(substitution.requestedQty * originalUnitPriceSnapshot)
    : 0;
  const proposedLineTotal = isValid
    ? roundCurrency(substitution.proposedQty * substitution.proposedUnitPrice)
    : 0;
  const unitPriceDelta = isValid
    ? roundCurrency(substitution.proposedUnitPrice - originalUnitPriceSnapshot)
    : 0;
  const totalPriceImpact = isValid
    ? roundCurrency(proposedLineTotal - originalLineTotal)
    : 0;

  const warningMessage = isRecommendedSubstitute
    ? null
    : `${proposedProduct.name} (${proposedProduct.id}) is not listed in ${requestedProduct.name}'s recommended substitutes. Verify customer acceptance and commercial impact before approval.`;

  return {
    substitution,
    requestedProduct,
    proposedProduct,
    originalUnitPriceSnapshot,
    originalLineTotal,
    proposedLineTotal,
    unitPriceDelta,
    totalPriceImpact,
    isRecommendedSubstitute,
    warningMessage,
    isValid,
    validationErrors,
    canDecideApproval: isValid && substitution.status === 'PENDING_CUSTOMER_APPROVAL',
    canAllocateProposedProduct: isValid && substitution.status === 'APPROVED'
  };
}
