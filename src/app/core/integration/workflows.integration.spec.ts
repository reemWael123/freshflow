import { TestBed } from '@angular/core/testing';
import { FRESHFLOW_API } from '../api/freshflow-api.contract';
import { MockFreshFlowApiService } from '../api/mock-freshflow-api.service';
import { buildDashboardSummary, deriveOrderLineProgress } from '../domain';
import { Fulfillment, Order } from '../models';
import { OperationsStore } from '../state/operations.store';

/**
 * End-to-End Business Workflow Integration Suite (Workflows A through H).
 * Exercises OperationsStore + MockFreshFlowApiService + Phase 1 pure domain rules together
 * against the pristine seed dataset.
 */
describe('FreshFlow End-to-End Workflows (A–H)', () => {
  let store: OperationsStore;
  let api: MockFreshFlowApiService;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [{ provide: FRESHFLOW_API, useExisting: MockFreshFlowApiService }]
    });
    api = TestBed.inject(MockFreshFlowApiService);
    store = TestBed.inject(OperationsStore);
    api.setLatencyEnabled(false);
    api.setFailNextWrite(false);
    api.setStaleSearchDelayEnabled(false);
    await store.resetDataset();
  });

  // =========================================================================
  // Workflow A — Order Review Workflow
  // =========================================================================
  it('Workflow A: inspects ORD-1001 credit exposure & pricing, then approves ORD-1001', async () => {
    const detailsBefore = store.getOrderDetailsView('ORD-1001')!;
    expect(detailsBefore.order.status).toBe('PENDING_REVIEW');
    expect(detailsBefore.creditExposure.currentOrderReservation).toBe(20000);
    expect(detailsBefore.lineSubtotal).toBe(10500); // Distinct from creditReservation!
    expect(detailsBefore.creditExposure.totalProjectedExposure).toBe(99098);
    expect(detailsBefore.creditExposure.canAcceptCommercially).toBeTrue();
    expect(detailsBefore.creditExposure.warnings.some((w) => w.code === 'HIGH_CREDIT_UTILIZATION')).toBeTrue(); // 99.1% utilization

    const approve = await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });
    expect(approve.ok).toBeTrue();
    expect(store.orderById().get('ORD-1001')?.status).toBe('APPROVED');
  });

  // =========================================================================
  // Workflow B — Allocation Workflow (Shelf-Life Rejection + Multi-Batch Split)
  // =========================================================================
  it('Workflow B: rejects ineligible B-001 on ORD-1001 and splits 100 KG across B-002 (60) + B-003 (40)', async () => {
    await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });

    // B-001 (expires 2026-12-05) has only 1d remaining at ORD-1001 delivery 2026-12-04; CUST-001 requires >= 3d
    const rejectB001 = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-001',
      quantity: 20,
      expectedBatchVersion: 3
    });
    expect(rejectB001.ok).toBeFalse();
    if (!rejectB001.ok) {
      expect(rejectB001.error.code).toBe('BATCH_INELIGIBLE');
    }

    // Split 100 KG across eligible B-002 (60 avail) + B-003 (60 avail)
    const multi = await store.allocateMultiple({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      entries: [
        { batchId: 'B-002', quantity: 60, expectedBatchVersion: 2 },
        { batchId: 'B-003', quantity: 40, expectedBatchVersion: 1 }
      ]
    });
    expect(multi.ok).toBeTrue();
    if (!multi.ok) return;
    expect(multi.data.totalAllocatedQuantity).toBe(100);
    expect(multi.data.allocations.length).toBe(2);

    // Batch inventory updated atomically
    expect(store.enrichedBatches().find((b) => b.batch.id === 'B-002')!.metrics.availableQty).toBe(0);
    expect(store.enrichedBatches().find((b) => b.batch.id === 'B-003')!.metrics.availableQty).toBe(20);

    // OI-1 fully allocated, OI-2 unallocated -> order is PARTIALLY_ALLOCATED
    expect(store.orderById().get('ORD-1001')?.status).toBe('PARTIALLY_ALLOCATED');
  });

  // =========================================================================
  // Workflow C — Version Conflict Recovery Workflow
  // =========================================================================
  it('Workflow C: detects VERSION_CONFLICT on eligible B-002, leaves state untouched, refreshes, and succeeds on retry', async () => {
    await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });
    const cachedVersion = store.batchById().get('B-002')!.version; // v2

    // Concurrent external event updates B-002 on server to v3 (-10 avail)
    const evt = await store.triggerConcurrentInventoryEvent({
      batchId: 'B-002',
      deductQty: 10
    });
    expect(evt.ok).toBeTrue();

    // Operator submits with stale cached v2 -> VERSION_CONFLICT
    const conflict = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 25,
      expectedBatchVersion: cachedVersion
    });
    expect(conflict.ok).toBeFalse();
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');
    expect(store.allocations().length).toBe(0);

    // Operator clicks Refresh -> gets authoritative v3 (50 avail) -> retries cleanly
    await store.refreshAll();
    const refreshed = store.batchById().get('B-002')!;
    expect(refreshed.version).toBe(3);

    const retry = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 25,
      expectedBatchVersion: refreshed.version
    });
    expect(retry.ok).toBeTrue();
    expect(store.batchById().get('B-002')!.version).toBe(4);
    expect(store.enrichedBatches().find((b) => b.batch.id === 'B-002')!.metrics.availableQty).toBe(25);
  });

  // =========================================================================
  // Workflow D — Partial Dispatch & Completion Workflow (ORD-1006)
  // =========================================================================
  it('Workflow D: dispatches partial shipments on ORD-1006, keeps PARTIALLY_FULFILLED until remaining reaches 0, then FULFILLED', async () => {
    // ORD-1006 starts PARTIALLY_FULFILLED: OI-8 (P-009), req 50, fulfilled 30 (FUL-001), remaining 20
    const initial = store.getOrderDetailsView('ORD-1006')!;
    expect(initial.order.status).toBe('PARTIALLY_FULFILLED');
    expect(initial.lineProgress[0].requestedQty).toBe(50);
    expect(initial.lineProgress[0].fulfilledQty).toBe(30);
    expect(initial.lineProgress[0].remainingQty).toBe(20);

    // Allocate remaining 20 KG from eligible B-023 (expires 2026-12-23, delivery 2026-12-07, received 39, allocated 1)
    const b023Before = store.batchById().get('B-023')!;
    const alloc = await store.allocateSingle({
      orderId: 'ORD-1006',
      orderItemId: 'OI-8',
      batchId: 'B-023',
      quantity: 20,
      expectedBatchVersion: b023Before.version
    });
    expect(alloc.ok).toBeTrue();
    if (!alloc.ok) return;

    // Shipment #2: dispatch 10 KG -> total fulfilled 40/50 -> MUST stay PARTIALLY_FULFILLED
    const ship2 = await store.createFulfillment({
      orderId: 'ORD-1006',
      items: [
        {
          orderItemId: 'OI-8',
          quantity: 10,
          source: 'LEDGER_ALLOCATION',
          allocationId: alloc.data.allocationId,
          batchId: 'B-023'
        }
      ]
    });
    expect(ship2.ok).toBeTrue();
    if (!ship2.ok) return;
    expect(ship2.data.shipmentNo).toBe(2);

    const midDetails = store.getOrderDetailsView('ORD-1006')!;
    expect(midDetails.order.status).toBe('PARTIALLY_FULFILLED');
    expect(midDetails.lineProgress[0].requestedQty).toBe(50); // Preserved permanently
    expect(midDetails.lineProgress[0].fulfilledQty).toBe(40);
    expect(midDetails.lineProgress[0].remainingQty).toBe(10);
    expect(midDetails.lineProgress[0].ledgerAllocatedQty).toBe(10); // Active ledger reduced 20 -> 10

    const b023Mid = store.batchById().get('B-023')!;
    expect(b023Mid.allocatedQty).toBe(b023Before.allocatedQty + 10);
    expect(b023Mid.dispatchedQty).toBe(10);

    // Shipment #3: dispatch final 10 KG -> total fulfilled 50/50 -> MUST transition to FULFILLED
    const ship3 = await store.createFulfillment({
      orderId: 'ORD-1006',
      items: [
        {
          orderItemId: 'OI-8',
          quantity: 10,
          source: 'LEDGER_ALLOCATION',
          allocationId: alloc.data.allocationId,
          batchId: 'B-023'
        }
      ]
    });
    expect(ship3.ok).toBeTrue();
    if (!ship3.ok) return;
    expect(ship3.data.shipmentNo).toBe(3);

    const finalDetails = store.getOrderDetailsView('ORD-1006')!;
    expect(finalDetails.order.status).toBe('FULFILLED');
    expect(finalDetails.lineProgress[0].requestedQty).toBe(50);
    expect(finalDetails.lineProgress[0].fulfilledQty).toBe(50);
    expect(finalDetails.lineProgress[0].remainingQty).toBe(0);
    expect(finalDetails.lineProgress[0].ledgerAllocatedQty).toBe(0);

    const b023Final = store.batchById().get('B-023')!;
    expect(b023Final.allocatedQty).toBe(b023Before.allocatedQty); // 1 (original) + 20 - 20 = 1
    expect(b023Final.dispatchedQty).toBe(20);
  });

  // =========================================================================
  // Workflow E — Legacy Pre-Seeded Allocated Order Dispatch (ORD-1004)
  // =========================================================================
  it('Workflow E: dispatches pre-seeded ORD-1004 as LEGACY_ALLOCATION with batchId: null and zero batch mutation', async () => {
    const details = store.getOrderDetailsView('ORD-1004')!;
    expect(details.order.status).toBe('ALLOCATED');
    expect(details.lineProgress[0].hasLegacyUnknownProvenance).toBeTrue();
    expect(details.lineProgress[0].legacyAllocatedQty).toBe(40);
    expect(details.lineProgress[0].unallocatedRemainingQty).toBe(0);

    // Overlapping new ledger allocation MUST be rejected because legacy already covers remaining qty
    const overlap = await store.allocateSingle({
      orderId: 'ORD-1004',
      orderItemId: 'OI-6',
      batchId: 'B-008',
      quantity: 10,
      expectedBatchVersion: 1
    });
    expect(overlap.ok).toBeFalse();
    if (!overlap.ok) {
      expect(overlap.error.code).toBe('VALIDATION');
    }

    // Snapshot all batches before legacy dispatch
    const batchSnapshotBefore = store.batches().map((b) => ({
      id: b.id,
      receivedQty: b.receivedQty,
      allocatedQty: b.allocatedQty,
      dispatchedQty: b.dispatchedQty,
      version: b.version
    }));

    // Partial legacy dispatch of 25 KG
    const legacyShip = await store.createFulfillment({
      orderId: 'ORD-1004',
      items: [
        {
          orderItemId: 'OI-6',
          quantity: 25,
          source: 'LEGACY_ALLOCATION',
          allocationId: null,
          batchId: null
        }
      ]
    });
    expect(legacyShip.ok).toBeTrue();
    if (!legacyShip.ok) return;
    expect(legacyShip.data.items[0].source).toBe('LEGACY_ALLOCATION');
    expect(legacyShip.data.items[0].batchId).toBeNull();
    expect(legacyShip.data.items[0].allocationId).toBeNull();

    // ZERO mutation to ANY inventory batch!
    const batchSnapshotAfter = store.batches().map((b) => ({
      id: b.id,
      receivedQty: b.receivedQty,
      allocatedQty: b.allocatedQty,
      dispatchedQty: b.dispatchedQty,
      version: b.version
    }));
    expect(batchSnapshotAfter).toEqual(batchSnapshotBefore);

    // Order is now PARTIALLY_FULFILLED with 25 fulfilled, 15 remaining legacy
    const after = store.getOrderDetailsView('ORD-1004')!;
    expect(after.order.status).toBe('PARTIALLY_FULFILLED');
    expect(after.lineProgress[0].fulfilledQty).toBe(25);
    expect(after.lineProgress[0].remainingQty).toBe(15);
    expect(after.lineProgress[0].legacyAllocatedQty).toBe(15);
  });

  // =========================================================================
  // Workflow F — Substitution Workflow (SUB-001 on ORD-1003 / OI-4)
  // =========================================================================
  it('Workflow F: approves SUB-001 without auto-allocation, preserves original P-008 & snapshot, then allocates & dispatches P-007 separately', async () => {
    // Approve ORD-1003 first
    const approveOrd = await store.reviewOrder({ orderId: 'ORD-1003', action: 'APPROVE' });
    expect(approveOrd.ok).toBeTrue();

    // Verify SUB-001 advisory warning (P-007 is outside P-008.substitutableWith)
    const subEvalBefore = store.substitutionEvaluations().find((e) => e.substitution.id === 'SUB-001')!;
    expect(subEvalBefore.warningMessage).not.toBeNull();
    expect(subEvalBefore.canAllocateProposedProduct).toBeFalse();

    const allocCountBefore = store.allocations().length;

    // Approve SUB-001
    const approveSub = await store.updateSubstitutionStatus({
      substitutionId: 'SUB-001',
      status: 'APPROVED',
      decisionNote: 'Customer approved P-007 replacement'
    });
    expect(approveSub.ok).toBeTrue();

    // CRITICAL INVARIANT: Approving substitution MUST NOT automatically allocate stock
    expect(store.allocations().length).toBe(allocCountBefore);

    // Original order line productId, requestedQty, and unitPriceSnapshot MUST remain intact
    const oi4 = store.orderById().get('ORD-1003')!.items.find((i) => i.id === 'OI-4')!;
    expect(oi4.productId).toBe('P-008');
    expect(oi4.requestedQty).toBe(20);
    expect(oi4.unitPriceSnapshot).toBe(120);

    // Separate explicit allocation of eligible P-007 batch B-008 linked to SUB-001
    const allocSub = await store.allocateSingle({
      orderId: 'ORD-1003',
      orderItemId: 'OI-4',
      batchId: 'B-008',
      quantity: 20,
      expectedBatchVersion: 1,
      substitutionId: 'SUB-001'
    });
    expect(allocSub.ok).toBeTrue();
    if (!allocSub.ok) return;
    expect(allocSub.data.productId).toBe('P-007');
    expect(allocSub.data.substitutionId).toBe('SUB-001');

    // Dispatch substituted line
    const shipSub = await store.createFulfillment({
      orderId: 'ORD-1003',
      items: [
        {
          orderItemId: 'OI-4',
          quantity: 20,
          source: 'LEDGER_ALLOCATION',
          allocationId: allocSub.data.allocationId,
          batchId: 'B-008',
          substitutionId: 'SUB-001'
        }
      ]
    });
    expect(shipSub.ok).toBeTrue();
    if (!shipSub.ok) return;
    expect(shipSub.data.items[0].productId).toBe('P-007');
    expect(shipSub.data.items[0].substitutionId).toBe('SUB-001');

    const progress = store.getOrderDetailsView('ORD-1003')!.lineProgress.find(
      (lp) => lp.orderItemId === 'OI-4'
    )!;
    expect(progress.fulfilledQty).toBe(20);
    expect(progress.remainingQty).toBe(0);
  });

  // =========================================================================
  // Workflow G — Credit Block & Account Hold Workflow (ORD-1005 & ORD-1019)
  // =========================================================================
  it('Workflow G: distinguishes ACCOUNT_ON_HOLD + CREDIT_BLOCK (ORD-1005) from ORDER_ON_HOLD (ORD-1019)', async () => {
    // ORD-1005 (CUST-005): BOTH account ON_HOLD and over credit limit
    const d1005 = store.getOrderDetailsView('ORD-1005')!;
    expect(d1005.creditExposure.isAccountOnHold).toBeTrue();
    expect(d1005.creditExposure.isCreditLimitExceeded).toBeTrue();
    expect(d1005.creditExposure.isOrderOnHold).toBeTrue();
    expect(d1005.creditExposure.canAcceptCommercially).toBeFalse();
    const blockers1005 = d1005.creditExposure.blockers.map((b) => b.code);
    expect(blockers1005).toContain('ACCOUNT_ON_HOLD');
    expect(blockers1005).toContain('CREDIT_BLOCK');
    expect(blockers1005).toContain('ORDER_ON_HOLD');

    // Direct APPROVE on an ON_HOLD order returns ORDER_ON_HOLD
    const fail1005Approve = await store.reviewOrder({ orderId: 'ORD-1005', action: 'APPROVE' });
    expect(fail1005Approve.ok).toBeFalse();
    if (!fail1005Approve.ok) {
      expect(fail1005Approve.error.code).toBe('ORDER_ON_HOLD');
    }

    // Explicit RELEASE_HOLD on ORD-1005 still blocks with ACCOUNT_ON_HOLD because CUST-005 is ON_HOLD
    const fail1005Release = await store.reviewOrder({ orderId: 'ORD-1005', action: 'RELEASE_HOLD' });
    expect(fail1005Release.ok).toBeFalse();
    if (!fail1005Release.ok) {
      expect(fail1005Release.error.code).toBe('ACCOUNT_ON_HOLD');
    }

    // ORD-1019 (CUST-003): ACTIVE account, within credit limit, ORDER_ON_HOLD only
    const d1019 = store.getOrderDetailsView('ORD-1019')!;
    expect(d1019.creditExposure.isAccountOnHold).toBeFalse();
    expect(d1019.creditExposure.isCreditLimitExceeded).toBeFalse();
    expect(d1019.creditExposure.isOrderOnHold).toBeTrue();
    expect(d1019.creditExposure.canAcceptCommercially).toBeFalse();
    expect(d1019.creditExposure.blockers.map((b) => b.code)).toEqual(['ORDER_ON_HOLD']);

    // Direct APPROVE rejected with ORDER_ON_HOLD
    const fail1019 = await store.reviewOrder({ orderId: 'ORD-1019', action: 'APPROVE' });
    expect(fail1019.ok).toBeFalse();
    if (!fail1019.ok) {
      expect(fail1019.error.code).toBe('ORDER_ON_HOLD');
    }

    // Explicit RELEASE_HOLD on ORD-1019 succeeds and approves it because CUST-003 is ACTIVE and within credit limit
    const releaseHold = await store.reviewOrder({ orderId: 'ORD-1019', action: 'RELEASE_HOLD' });
    expect(releaseHold.ok).toBeTrue();
    expect(store.orderById().get('ORD-1019')?.status).toBe('APPROVED');
  });

  // =========================================================================
  // Workflow H — Over-Fulfillment & Invalid Data Handling Workflow
  // =========================================================================
  it('Workflow H: rejects excess dispatch via API and surfaces integrity errors & critical alerts on corrupted historical state', async () => {
    // 1. API rejects attempting to dispatch more than remaining quantity on ORD-1004 (40 remaining)
    const excessDispatch = await store.createFulfillment({
      orderId: 'ORD-1004',
      items: [
        {
          orderItemId: 'OI-6',
          quantity: 45,
          source: 'LEGACY_ALLOCATION',
          allocationId: null,
          batchId: null
        }
      ]
    });
    expect(excessDispatch.ok).toBeFalse();
    if (!excessDispatch.ok) {
      expect(excessDispatch.error.code).toBe('VALIDATION');
    }

    // 2. Historical over-fulfilled / invalid state fails closed in domain rules & dashboard alerts
    const corruptOrder: Order = {
      id: 'ORD-CORRUPT',
      customerId: 'CUST-001',
      createdAt: '2026-12-01T08:00:00+02:00',
      requestedDeliveryDate: '2026-12-05',
      status: 'PARTIALLY_FULFILLED',
      creditReservation: 5000,
      version: 1,
      items: [
        {
          id: 'OI-CORRUPT-1',
          productId: 'P-001',
          requestedQty: 50,
          unitPriceSnapshot: 85
        }
      ]
    };
    const overFulfillments: Fulfillment[] = [
      {
        id: 'FUL-OVER-1',
        orderId: 'ORD-CORRUPT',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T08:00:00+02:00',
        items: [{ orderItemId: 'OI-CORRUPT-1', productId: 'P-001', qty: 65 }]
      }
    ];

    const lp = deriveOrderLineProgress(corruptOrder, corruptOrder.items[0], [], overFulfillments, []);
    expect(lp.isOverFulfilled).toBeTrue();
    expect(lp.overFulfilledQty).toBe(15);
    expect(lp.hasIntegrityIssues).toBeTrue();
    expect(lp.isNormalComplete).toBeFalse(); // Over-fulfilled line NEVER counts as cleanly complete!
    expect(lp.isCompleteOrResolved).toBeFalse();

    // Dashboard flags critical integrity alert
    const baseDataset = store.runtimeDataset();
    const summary = buildDashboardSummary(
      {
        ...baseDataset,
        orders: [...baseDataset.orders, corruptOrder],
        fulfillments: [...baseDataset.fulfillments, ...overFulfillments]
      },
      '2026-12-01',
      store.seedPreAllocatedOrderIds()
    );
    const integrityAlert = summary.allocationIssueItems.find((a) =>
      a.id.includes('ORD-CORRUPT')
    );
    expect(integrityAlert).toBeDefined();
    expect(integrityAlert?.severity).toBe('CRITICAL');
  });
});
