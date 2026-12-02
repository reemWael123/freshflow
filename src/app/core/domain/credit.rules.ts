import {
  CreditExposureSummary,
  CreditIssue,
  Customer,
  Order,
  OrderStatus
} from '../models';
import { calculateOrderLineSubtotalChecked, roundCurrency } from './pricing.rules';
import { validateNonNegativeQuantity } from './quantity.utils';

/**
 * Isolated open-reservation credit policy.
 * Business assumption: all non-fulfilled orders — including `ON_HOLD` and
 * `PARTIALLY_FULFILLED` — hold their `creditReservation` against customer exposure,
 * with each order reservation counted exactly once.
 */
export const OPEN_RESERVATION_STATUSES: ReadonlySet<OrderStatus> = new Set<OrderStatus>([
  'PENDING_REVIEW',
  'APPROVED',
  'PARTIALLY_ALLOCATED',
  'ALLOCATED',
  'PARTIALLY_FULFILLED',
  'ON_HOLD'
]);

export const HIGH_CREDIT_UTILIZATION_PERCENT = 85;

export function isOrderOpenForCreditPolicy(order: Order): boolean {
  return OPEN_RESERVATION_STATUSES.has(order.status);
}

/**
 * Evaluates customer credit exposure and commercial restrictions.
 * - Keeps `ACCOUNT_ON_HOLD`, `CREDIT_BLOCK`, `ORDER_ON_HOLD`, and `DATA_INTEGRITY_ERROR` strictly distinct.
 * - Counts each open order's `creditReservation` at most once.
 * - Never equates `order.creditReservation` with line subtotal; surfaces a warning if they differ.
 * - Fails closed (`canAcceptCommercially = false`) when any numeric credit/order field is invalid.
 */
export function evaluateCustomerCreditExposure(
  customer: Customer,
  allCustomerOrders: readonly Order[],
  currentOrder?: Order | null
): CreditExposureSummary {
  const seenOrderIds = new Set<string>();
  const includedOpenOrderIds: string[] = [];
  const blockers: CreditIssue[] = [];
  const warnings: CreditIssue[] = [];
  let hasIntegrityIssues = false;

  const creditLimitCheck = validateNonNegativeQuantity(
    customer.creditLimit,
    `Credit limit for ${customer.id}`
  );
  if (!creditLimitCheck.valid) {
    hasIntegrityIssues = true;
    blockers.push({
      code: 'DATA_INTEGRITY_ERROR',
      severity: 'BLOCKER',
      message: creditLimitCheck.reason
    });
  }

  const balanceCheck = validateNonNegativeQuantity(
    customer.outstandingBalance,
    `Outstanding balance for ${customer.id}`
  );
  if (!balanceCheck.valid) {
    hasIntegrityIssues = true;
    blockers.push({
      code: 'DATA_INTEGRITY_ERROR',
      severity: 'BLOCKER',
      message: balanceCheck.reason
    });
  }

  let currentOrderReservation = 0;
  let otherOpenReservations = 0;

  if (currentOrder && currentOrder.customerId === customer.id) {
    seenOrderIds.add(currentOrder.id);
    if (isOrderOpenForCreditPolicy(currentOrder)) {
      const resCheck = validateNonNegativeQuantity(
        currentOrder.creditReservation,
        `Credit reservation for order ${currentOrder.id}`
      );
      if (!resCheck.valid) {
        hasIntegrityIssues = true;
        blockers.push({
          code: 'DATA_INTEGRITY_ERROR',
          severity: 'BLOCKER',
          message: resCheck.reason
        });
      } else {
        currentOrderReservation = roundCurrency(resCheck.value);
        includedOpenOrderIds.push(currentOrder.id);
      }
    }
  }

  for (const order of allCustomerOrders) {
    if (order.customerId !== customer.id) {
      continue;
    }
    if (seenOrderIds.has(order.id)) {
      continue;
    }
    seenOrderIds.add(order.id);

    if (isOrderOpenForCreditPolicy(order)) {
      const resCheck = validateNonNegativeQuantity(
        order.creditReservation,
        `Credit reservation for order ${order.id}`
      );
      if (!resCheck.valid) {
        hasIntegrityIssues = true;
        blockers.push({
          code: 'DATA_INTEGRITY_ERROR',
          severity: 'BLOCKER',
          message: resCheck.reason
        });
        continue;
      }
      otherOpenReservations = roundCurrency(otherOpenReservations + resCheck.value);
      includedOpenOrderIds.push(order.id);
    }
  }

  const creditLimit = creditLimitCheck.valid ? creditLimitCheck.value : 0;
  const outstandingBalance = balanceCheck.valid ? roundCurrency(balanceCheck.value) : 0;
  const totalOpenReservations = roundCurrency(currentOrderReservation + otherOpenReservations);
  const totalProjectedExposure = roundCurrency(outstandingBalance + totalOpenReservations);
  const remainingCredit = roundCurrency(creditLimit - totalProjectedExposure);
  const utilizationPercent =
    creditLimit > 0
      ? roundCurrency((totalProjectedExposure / creditLimit) * 100)
      : totalProjectedExposure > 0
        ? 100
        : 0;

  const isAccountOnHold = customer.status === 'ON_HOLD';
  const isCreditLimitExceeded =
    creditLimitCheck.valid && totalProjectedExposure > creditLimit;
  const isOrderOnHold = currentOrder?.status === 'ON_HOLD';

  if (isAccountOnHold) {
    blockers.push({
      code: 'ACCOUNT_ON_HOLD',
      severity: 'BLOCKER',
      message: `Customer account ${customer.name} (${customer.id}) is ON_HOLD. Commercial acceptance is blocked until the account hold is lifted.`
    });
  }

  if (isCreditLimitExceeded) {
    const excess = roundCurrency(totalProjectedExposure - creditLimit);
    blockers.push({
      code: 'CREDIT_BLOCK',
      severity: 'BLOCKER',
      message: `Projected credit exposure (${totalProjectedExposure.toLocaleString('en-US')} EGP) exceeds credit limit (${creditLimit.toLocaleString('en-US')} EGP) by ${excess.toLocaleString('en-US')} EGP.`
    });
  }

  if (isOrderOnHold) {
    blockers.push({
      code: 'ORDER_ON_HOLD',
      severity: 'BLOCKER',
      message: `Order ${currentOrder?.id} is currently ON_HOLD and requires explicit hold release before processing.`
    });
  }

  if (
    !hasIntegrityIssues &&
    !isCreditLimitExceeded &&
    utilizationPercent >= HIGH_CREDIT_UTILIZATION_PERCENT
  ) {
    warnings.push({
      code: 'HIGH_CREDIT_UTILIZATION',
      severity: 'WARNING',
      message: `Projected credit utilization is ${utilizationPercent}% (${remainingCredit.toLocaleString('en-US')} EGP remaining).`
    });
  }

  if (currentOrder) {
    const subtotalCheck = calculateOrderLineSubtotalChecked(currentOrder.items);
    if (!subtotalCheck.valid) {
      hasIntegrityIssues = true;
      blockers.push({
        code: 'DATA_INTEGRITY_ERROR',
        severity: 'BLOCKER',
        message: `Order ${currentOrder.id} has invalid line pricing data: ${subtotalCheck.errors.join(' ')}`
      });
    } else if (
      Number.isFinite(currentOrder.creditReservation) &&
      Math.abs(subtotalCheck.subtotal - currentOrder.creditReservation) > 0.01
    ) {
      warnings.push({
        code: 'RESERVATION_SUBTOTAL_MISMATCH',
        severity: 'WARNING',
        message: `Order credit reservation (${currentOrder.creditReservation.toLocaleString('en-US')} EGP) differs from current line subtotal (${subtotalCheck.subtotal.toLocaleString('en-US')} EGP). Credit checks use the explicit credit reservation.`
      });
    }
  }

  const canAcceptCommercially =
    !hasIntegrityIssues && !isAccountOnHold && !isCreditLimitExceeded && !isOrderOnHold;

  return {
    customerId: customer.id,
    customerStatus: customer.status,
    creditLimit,
    outstandingBalance,
    currentOrderReservation,
    otherOpenReservations,
    totalOpenReservations,
    totalProjectedExposure,
    remainingCredit,
    utilizationPercent,
    isAccountOnHold,
    isCreditLimitExceeded,
    isOrderOnHold,
    hasIntegrityIssues,
    canAcceptCommercially,
    blockers,
    warnings,
    includedOpenOrderIds
  };
}
