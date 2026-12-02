import seedData from '../api/seed-data.json';
import { FreshFlowRuntimeDataset, FreshFlowSeedDataset } from '../models';
import { buildDashboardSummary } from './dashboard.rules';
import { hydrateInventoryBatch } from './inventory.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;

function createSeedRuntimeDataset(): FreshFlowRuntimeDataset {
  return {
    ...seed,
    inventoryBatches: seed.inventoryBatches.map(hydrateInventoryBatch),
    allocations: []
  };
}

describe('dashboard.rules', () => {
  it('computes accurate operational counts and drill-down links from pristine seed data', () => {
    const dataset = createSeedRuntimeDataset();
    const preAllocatedIds = new Set(
      seed.orders.filter((o) => o.status === 'ALLOCATED').map((o) => o.id)
    );

    const summary = buildDashboardSummary(dataset, seed.meta.asOf, preAllocatedIds);

    expect(summary.pendingReviewCount).toBe(11);
    expect(summary.dispatchQueueCount).toBe(6); // 3 ALLOCATED + 3 PARTIALLY_FULFILLED
    expect(summary.pendingSubstitutionsCount).toBe(1);

    // Expiring batches as of 2026-12-01 (<= 5 days): B-009 (1d), B-005 (2d), B-012 (2d), B-006 (3d), B-001 (4d), B-010 (5d)
    const expiringIds = summary.expiringBatchItems.map((i) => i.id);
    expect(expiringIds).toEqual(['B-009', 'B-005', 'B-012', 'B-006', 'B-001', 'B-010']);

    // Allocation issues must include ORD-1001 (B-001 ineligible) and ORD-1003 (pending SUB-001 + ineligible batches)
    const allocationIssueOrderIds = summary.allocationIssueItems.map((i) => i.id);
    expect(allocationIssueOrderIds).toContain('ORD-1001');
    expect(allocationIssueOrderIds).toContain('ORD-1003');

    // Credit alerts must include CUST-005 (CRITICAL: ON_HOLD + over limit) and CUST-001 (WARNING: 99.1% utilized)
    const cust005Alert = summary.creditAlertItems.find((i) => i.id === 'CUST-005');
    const cust001Alert = summary.creditAlertItems.find((i) => i.id === 'CUST-001');
    expect(cust005Alert?.severity).toBe('CRITICAL');
    expect(cust005Alert?.route).toEqual(['/customers', 'CUST-005']);
    expect(cust001Alert?.severity).toBe('WARNING');
    expect(cust001Alert?.route).toEqual(['/customers', 'CUST-001']);
  });

  it('surfaces over-fulfilled orders as CRITICAL operational alerts instead of silently ignoring them', () => {
    const dataset = createSeedRuntimeDataset();
    const overFulfilledDataset: FreshFlowRuntimeDataset = {
      ...dataset,
      fulfillments: [
        ...dataset.fulfillments,
        {
          id: 'FUL-OV-DASH',
          orderId: 'ORD-1006',
          shipmentNo: 2,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-8',
              productId: 'P-009',
              qty: 30, // 30 seed + 30 = 60 > 50 requested
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        }
      ]
    };

    const summary = buildDashboardSummary(overFulfilledDataset, seed.meta.asOf);
    const ord1006Alert = summary.allocationIssueItems.find((i) => i.id === 'ORD-1006');
    expect(ord1006Alert).toBeDefined();
    expect(ord1006Alert?.severity).toBe('CRITICAL');
    expect(ord1006Alert?.subtitle).toContain('over-fulfilled (60/50)');
  });
});
