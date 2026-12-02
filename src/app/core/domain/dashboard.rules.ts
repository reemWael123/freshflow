import {
  DashboardAlertItem,
  DashboardSummary,
  FreshFlowRuntimeDataset
} from '../models';
import { evaluateCustomerCreditExposure } from './credit.rules';
import {
  calculateBatchMetrics,
  evaluateBatchEligibility,
  evaluateBatchExpiryAsOf
} from './inventory.rules';
import { deriveAllOrderLineProgress } from './order-lifecycle.rules';

/**
 * Builds operational dashboard metrics and clickable drill-down alert lists
 * directly from authoritative runtime state.
 */
export function buildDashboardSummary(
  dataset: FreshFlowRuntimeDataset,
  asOfDate: string,
  seedPreAllocatedOrderIds?: ReadonlySet<string>
): DashboardSummary {
  const customerById = new Map(dataset.customers.map((c) => [c.id, c]));
  const productById = new Map(dataset.products.map((p) => [p.id, p]));
  const warehouseById = new Map(dataset.warehouses.map((w) => [w.id, w]));

  const pendingReviewItems: DashboardAlertItem[] = [];
  const allocationIssueItems: DashboardAlertItem[] = [];
  const dispatchQueueItems: DashboardAlertItem[] = [];

  for (const order of dataset.orders) {
    const customer = customerById.get(order.customerId);
    const customerName = customer?.name ?? order.customerId;

    const orderAllocations = dataset.allocations.filter((a) => a.orderId === order.id);
    const orderFulfillments = dataset.fulfillments.filter((f) => f.orderId === order.id);
    const orderSubstitutions = dataset.substitutionRequests.filter(
      (s) => s.orderId === order.id
    );

    const lineProgress = deriveAllOrderLineProgress(
      order,
      orderAllocations,
      orderFulfillments,
      orderSubstitutions,
      seedPreAllocatedOrderIds
    );

    if (order.status === 'PENDING_REVIEW') {
      pendingReviewItems.push({
        id: order.id,
        title: `${order.id} — ${customerName}`,
        subtitle: `Delivery ${order.requestedDeliveryDate} · ${order.items.length} line(s)`,
        severity: 'INFO',
        route: ['/orders', order.id]
      });
    }

    const totalDispatchable = lineProgress.reduce(
      (sum, lp) => sum + lp.dispatchableLedgerQty + lp.dispatchableLegacyQty,
      0
    );
    const totalRemaining = lineProgress.reduce((sum, lp) => sum + lp.remainingQty, 0);

    if (
      order.status === 'ALLOCATED' ||
      order.status === 'PARTIALLY_FULFILLED' ||
      (order.status === 'PARTIALLY_ALLOCATED' && totalDispatchable > 0)
    ) {
      dispatchQueueItems.push({
        id: order.id,
        title: `${order.id} — ${customerName}`,
        subtitle: `${order.status.replace(/_/g, ' ')} · ${totalDispatchable} ready / ${totalRemaining} remaining`,
        severity: order.status === 'PARTIALLY_FULFILLED' ? 'WARNING' : 'INFO',
        route: ['/orders', order.id],
        queryParams: { tab: 'fulfillment' }
      });
    }

    // Allocation issues: active orders with unallocated quantities where some product
    // batches are ineligible at requested delivery date or total eligible stock is short.
    if (
      customer &&
      order.status !== 'FULFILLED' &&
      order.status !== 'ON_HOLD'
    ) {
      const issueDescriptions: string[] = [];

      for (const lp of lineProgress) {
        if (lp.isOverFulfilled) {
          const productName =
            productById.get(lp.requestedProductId)?.name ?? lp.requestedProductId;
          issueDescriptions.push(
            `${productName}: over-fulfilled (${lp.fulfilledQty}/${lp.requestedQty})`
          );
          continue;
        }

        if (lp.hasIntegrityIssues) {
          const productName =
            productById.get(lp.requestedProductId)?.name ?? lp.requestedProductId;
          issueDescriptions.push(
            `${productName}: ${lp.integrityIssues.length} data-integrity issue(s)`
          );
          continue;
        }

        if (lp.unallocatedRemainingQty <= 0 || lp.isCompleteOrResolved) {
          continue;
        }

        const productBatches = dataset.inventoryBatches.filter(
          (b) => b.productId === lp.effectiveProductId
        );
        const evaluations = productBatches.map((batch) =>
          evaluateBatchEligibility(batch, customer, order.requestedDeliveryDate, asOfDate)
        );
        const eligibleStock = evaluations
          .filter((ev) => ev.eligible)
          .reduce((sum, ev) => sum + ev.metrics.availableQty, 0);
        const ineligibleWithStock = evaluations.filter(
          (ev) => !ev.eligible && ev.metrics.availableQty > 0
        );
        const productName = productById.get(lp.effectiveProductId)?.name ?? lp.effectiveProductId;

        if (eligibleStock < lp.unallocatedRemainingQty) {
          issueDescriptions.push(
            `${productName}: short eligible stock (${eligibleStock}/${lp.unallocatedRemainingQty})`
          );
        } else if (ineligibleWithStock.length > 0) {
          issueDescriptions.push(
            `${productName}: ${ineligibleWithStock.length} batch(es) ineligible for ${customer.minimumRemainingShelfLifeDays}d shelf life`
          );
        }
      }

      const pendingSubs = orderSubstitutions.filter(
        (sub) => sub.status === 'PENDING_CUSTOMER_APPROVAL'
      );
      if (pendingSubs.length > 0) {
        issueDescriptions.push(`${pendingSubs.length} pending substitution approval`);
      }

      if (issueDescriptions.length > 0) {
        allocationIssueItems.push({
          id: order.id,
          title: `${order.id} — ${customerName}`,
          subtitle: issueDescriptions.join(' · '),
          severity:
            issueDescriptions.some(
              (d) =>
                d.includes('short eligible stock') ||
                d.includes('over-fulfilled') ||
                d.includes('data-integrity')
            ) ||
            pendingSubs.length > 0
              ? 'CRITICAL'
              : 'WARNING',
          route: ['/orders', order.id],
          queryParams: { tab: 'allocation' }
        });
      }
    }
  }

  // Expiring batches evaluated against meta.asOf
  const expiringBatchItems: DashboardAlertItem[] = dataset.inventoryBatches
    .map((batch) => ({
      batch,
      metrics: calculateBatchMetrics(batch),
      expiry: evaluateBatchExpiryAsOf(batch, asOfDate)
    }))
    .filter(
      ({ expiry, metrics }) =>
        (expiry.alertLevel === 'EXPIRED' ||
          expiry.alertLevel === 'CRITICAL' ||
          expiry.alertLevel === 'WARNING') &&
        metrics.availableQty + metrics.allocatedQty > 0
    )
    .sort((a, b) => a.expiry.remainingDaysAsOf - b.expiry.remainingDaysAsOf)
    .map(({ batch, metrics, expiry }) => {
      const product = productById.get(batch.productId);
      const warehouse = warehouseById.get(batch.warehouseId);
      return {
        id: batch.id,
        title: `${batch.id} — ${product?.name ?? batch.productId}`,
        subtitle: `${expiry.label} (${batch.expiryDate}) · ${metrics.availableQty} ${product?.unit ?? ''} avail · ${warehouse?.name ?? batch.warehouseId}`,
        severity: expiry.alertLevel === 'WARNING' ? 'WARNING' : 'CRITICAL',
        route: ['/inventory'],
        queryParams: { batchId: batch.id }
      };
    });

  // Customer credit & account-hold alerts
  const creditAlertItems: DashboardAlertItem[] = [];
  for (const customer of dataset.customers) {
    const customerOrders = dataset.orders.filter((o) => o.customerId === customer.id);
    const exposure = evaluateCustomerCreditExposure(customer, customerOrders);

    if (exposure.isAccountOnHold || exposure.isCreditLimitExceeded || exposure.warnings.length > 0) {
      const tags: string[] = [];
      if (exposure.isAccountOnHold) {
        tags.push('Account ON_HOLD');
      }
      if (exposure.isCreditLimitExceeded) {
        tags.push('Credit Limit Exceeded');
      } else if (exposure.warnings.length > 0) {
        tags.push(`${exposure.utilizationPercent}% Credit Utilized`);
      }

      creditAlertItems.push({
        id: customer.id,
        title: `${customer.name} (${customer.id})`,
        subtitle: `${tags.join(' · ')} · Exposure ${exposure.totalProjectedExposure.toLocaleString('en-US')} / ${customer.creditLimit.toLocaleString('en-US')} EGP`,
        severity:
          exposure.isAccountOnHold || exposure.isCreditLimitExceeded ? 'CRITICAL' : 'WARNING',
        route: ['/customers', customer.id]
      });
    }
  }

  const pendingSubstitutionsCount = dataset.substitutionRequests.filter(
    (sub) => sub.status === 'PENDING_CUSTOMER_APPROVAL'
  ).length;

  return {
    asOf: asOfDate,
    pendingReviewCount: pendingReviewItems.length,
    allocationIssuesCount: allocationIssueItems.length,
    expiringBatchesCount: expiringBatchItems.length,
    dispatchQueueCount: dispatchQueueItems.length,
    creditAlertsCount: creditAlertItems.length,
    pendingSubstitutionsCount,
    pendingReviewItems,
    allocationIssueItems,
    expiringBatchItems,
    dispatchQueueItems,
    creditAlertItems
  };
}
