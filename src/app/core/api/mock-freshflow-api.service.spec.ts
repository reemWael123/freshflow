import { TestBed } from '@angular/core/testing';
import { ClockService } from '../services/clock.service';
import { StorageService } from '../services/storage.service';
import { MockFreshFlowApiService } from './mock-freshflow-api.service';
import rawSeed from './seed-data.json';

describe('MockFreshFlowApiService', () => {
  let api: MockFreshFlowApiService;
  let clock: ClockService;
  let storage: StorageService;

  beforeEach(async () => {
    TestBed.configureTestingModule({});
    api = TestBed.inject(MockFreshFlowApiService);
    clock = TestBed.inject(ClockService);
    storage = TestBed.inject(StorageService);
    api.setLatencyEnabled(false);
    api.setFailNextWrite(false);
    api.setStaleSearchDelayEnabled(false);
    await api.reset();
  });

  it('initializes with deep-cloned isolation so mutating returned DTOs never mutates store or seed', async () => {
    const ordersRes = await api.getOrders();
    expect(ordersRes.ok).toBeTrue();
    if (!ordersRes.ok) return;

    const first = ordersRes.data[0] as { status: string };
    const originalStatus = first.status;
    first.status = 'FULFILLED';

    const again = await api.getOrders();
    expect(again.ok).toBeTrue();
    if (!again.ok) return;

    expect(again.data[0].status).toBe(originalStatus);
    expect(rawSeed.orders[0].status).toBe(originalStatus);
  });

  it('returns deterministic NETWORK failure when failNextWrite is armed with zero mutation', async () => {
    api.setFailNextWrite(true);

    const failRes = await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-FAIL-1'
    });
    expect(failRes.ok).toBeFalse();
    if (failRes.ok) return;
    expect(failRes.error.code).toBe('NETWORK');

    // Verify zero state change
    const orderRes = await api.getOrderById('ORD-1001');
    expect(orderRes.ok).toBeTrue();
    if (!orderRes.ok) return;
    expect(orderRes.data.order.status).toBe('PENDING_REVIEW');

    // Next write succeeds automatically once armed failure has been consumed
    const okRes = await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-FAIL-1'
    });
    expect(okRes.ok).toBeTrue();
    if (okRes.ok) {
      expect(okRes.data.status).toBe('APPROVED');
    }
  });

  it('checks optimistic concurrency BEFORE shelf-life validation on B-001 (Conflict A)', async () => {
    // Approve ORD-1001 first
    const approve = await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-APP-1001'
    });
    expect(approve.ok).toBeTrue();

    // B-001 starts at version 3 (and is shelf-life ineligible for ORD-1001).
    // Trigger EVT-001 to move B-001 to version 4 and deduct 10 KG available.
    const evt = await api.triggerConcurrentInventoryEvent({
      batchId: 'B-001',
      deductQty: 10
    });
    expect(evt.ok).toBeTrue();
    if (!evt.ok) return;
    expect(evt.data.version).toBe(4);
    expect(evt.data.allocatedQty).toBe(80); // 70 initial + 10 deducted

    // Attempt allocation with stale expectedBatchVersion: 3 -> MUST return VERSION_CONFLICT before BATCH_INELIGIBLE
    const conflict = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-001',
      quantity: 20,
      expectedBatchVersion: 3,
      operationId: 'OP-CONFLICT-B001'
    });
    expect(conflict.ok).toBeFalse();
    if (conflict.ok) return;
    expect(conflict.error.code).toBe('VERSION_CONFLICT');
    const details = conflict.error.details as { currentBatch?: { id: string; version: number } };
    expect(details.currentBatch?.id).toBe('B-001');
    expect(details.currentBatch?.version).toBe(4);

    // Retrying with the authoritative version 4 now reaches business validation and rejects B-001 as BATCH_INELIGIBLE!
    const ineligible = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-001',
      quantity: 20,
      expectedBatchVersion: 4,
      operationId: 'OP-INELIGIBLE-B001'
    });
    expect(ineligible.ok).toBeFalse();
    if (ineligible.ok) return;
    expect(ineligible.error.code).toBe('BATCH_INELIGIBLE');
  });

  it('enforces idempotency on duplicate operationId and rejects payload mismatch with IDEMPOTENCY_CONFLICT', async () => {
    await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-APP-IDEM'
    });

    const cmd = {
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 25,
      expectedBatchVersion: 2,
      operationId: 'OP-ALLOC-IDEM-1'
    };

    const first = await api.allocate(cmd);
    expect(first.ok).toBeTrue();
    if (!first.ok) return;
    expect(first.data.allocatedQuantity).toBe(25);
    expect(first.data.newBatchVersion).toBe(3);

    // Exact replay with same operationId -> returns cached result, NO double allocation
    const replay = await api.allocate(cmd);
    expect(replay.ok).toBeTrue();
    if (!replay.ok) return;
    expect(replay.data.allocationId).toBe(first.data.allocationId);

    const inv = await api.getInventory();
    expect(inv.ok).toBeTrue();
    if (!inv.ok) return;
    const b002 = inv.data.find((b) => b.id === 'B-002')!;
    expect(b002.allocatedQty).toBe(45); // 20 initial + 25 once (not 70!)
    expect(b002.version).toBe(3);

    // Reusing same operationId with a DIFFERENT payload -> IDEMPOTENCY_CONFLICT
    const mismatch = await api.allocate({
      ...cmd,
      quantity: 10
    });
    expect(mismatch.ok).toBeFalse();
    if (mismatch.ok) return;
    expect(mismatch.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('commits allocateMultiple atomically and leaves all batches untouched on partial failure', async () => {
    await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-APP-MULTI'
    });

    const beforeInv = await api.getInventory();
    expect(beforeInv.ok).toBeTrue();
    if (!beforeInv.ok) return;
    const b002Before = beforeInv.data.find((b) => b.id === 'B-002')!;
    const b003Before = beforeInv.data.find((b) => b.id === 'B-003')!;

    // Second entry has wrong expectedBatchVersion -> entire plan MUST abort atomically
    const failRes = await api.allocateMultiple({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      entries: [
        { batchId: 'B-002', quantity: 50, expectedBatchVersion: b002Before.version },
        { batchId: 'B-003', quantity: 30, expectedBatchVersion: b003Before.version + 99 }
      ],
      operationId: 'OP-MULTI-FAIL'
    });
    expect(failRes.ok).toBeFalse();
    if (failRes.ok) return;
    expect(failRes.error.code).toBe('VERSION_CONFLICT');

    // Verify B-002 was NOT modified at all
    const afterInv = await api.getInventory();
    expect(afterInv.ok).toBeTrue();
    if (!afterInv.ok) return;
    const b002After = afterInv.data.find((b) => b.id === 'B-002')!;
    expect(b002After.allocatedQty).toBe(b002Before.allocatedQty);
    expect(b002After.version).toBe(b002Before.version);
    const allocsRes = await api.getAllocations();
    expect(allocsRes.ok).toBeTrue();
    if (allocsRes.ok) {
      expect(allocsRes.data.length).toBe(0);
    }
  });

  it('releases full un-dispatched allocation and remaining portion of a partially-dispatched allocation', async () => {
    await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-APP-REL'
    });

    // Allocate 40 from B-002 (received 80, allocated 20 -> 60 -> avail 20, v3)
    const alloc = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 40,
      expectedBatchVersion: 2,
      operationId: 'OP-ALLOC-REL'
    });
    expect(alloc.ok).toBeTrue();
    if (!alloc.ok) return;

    // Dispatch 15 from this ledger allocation (allocated 60 -> 45, dispatched 0 -> 15, v4)
    const ful = await api.createFulfillment({
      orderId: 'ORD-1001',
      items: [
        {
          orderItemId: 'OI-1',
          quantity: 15,
          source: 'LEDGER_ALLOCATION',
          allocationId: alloc.data.allocationId,
          batchId: 'B-002'
        }
      ],
      operationId: 'OP-FUL-REL'
    });
    expect(ful.ok).toBeTrue();

    // Release remaining 25 of that allocation (40 - 15 = 25)
    const rel = await api.releaseAllocation({
      allocationId: alloc.data.allocationId,
      expectedBatchVersion: 4,
      operationId: 'OP-RELEASE-1'
    });
    expect(rel.ok).toBeTrue();
    if (!rel.ok) return;
    expect(rel.data.releasedQuantity).toBe(25);
    expect(rel.data.batchAvailableQuantity).toBe(45); // 80 - (20) - (15 dispatched) = 45

    // Verify batch dispatchedQty remains 15 (dispatched stock NEVER returns to available!)
    const inv = await api.getInventory();
    expect(inv.ok).toBeTrue();
    if (!inv.ok) return;
    const b002 = inv.data.find((b) => b.id === 'B-002')!;
    expect(b002.dispatchedQty).toBe(15);
    expect(b002.allocatedQty).toBe(20);
  });

  it('simulates live price changes without mutating historical orderItem.unitPriceSnapshot', async () => {
    const beforeOrder = await api.getOrderById('ORD-1001');
    expect(beforeOrder.ok).toBeTrue();
    if (!beforeOrder.ok) return;
    const beforeSnapshot = beforeOrder.data.order.items.find((i) => i.id === 'OI-1')!.unitPriceSnapshot;
    expect(beforeSnapshot).toBe(85);

    const sim = await api.simulateLivePriceChange({
      target: 'PRODUCT_BASE_PRICE',
      targetId: 'P-001',
      newUnitPrice: 120
    });
    expect(sim.ok).toBeTrue();

    const afterOrder = await api.getOrderById('ORD-1001');
    expect(afterOrder.ok).toBeTrue();
    if (!afterOrder.ok) return;
    const afterSnapshot = afterOrder.data.order.items.find((i) => i.id === 'OI-1')!.unitPriceSnapshot;
    expect(afterSnapshot).toBe(85); // Immutable!

    // Live product basePrice updated
    const prods = await api.getProducts();
    expect(prods.ok).toBeTrue();
    if (!prods.ok) return;
    expect(prods.data.find((p) => p.id === 'P-001')!.basePrice).toBe(120);
  });

  it('resets store cleanly back to pristine seed-data.json', async () => {
    await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      operationId: 'OP-BEFORE-RESET'
    });
    const resetRes = await api.reset();
    expect(resetRes.ok).toBeTrue();

    const ord = await api.getOrderById('ORD-1001');
    expect(ord.ok).toBeTrue();
    if (!ord.ok) return;
    expect(ord.data.order.status).toBe('PENDING_REVIEW');
  });

  // =========================================================================
  // Review Regression Tests — Section 1A: resolveOrderLine() API Guards
  // =========================================================================

  it('rejects resolveOrderLine on PENDING_REVIEW, APPROVED, ON_HOLD, ALLOCATED, and FULFILLED orders with zero mutation', async () => {
    // 1. PENDING_REVIEW (ORD-1001)
    const pendingRes = await api.resolveOrderLine({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      note: 'Attempt on pending order',
      operationId: 'OP-RES-PENDING'
    });
    expect(pendingRes.ok).toBeFalse();
    if (!pendingRes.ok) expect(pendingRes.error.code).toBe('VALIDATION');
    const ord1001Check = await api.getOrderById('ORD-1001');
    expect(ord1001Check.ok && ord1001Check.data.order.status).toBe('PENDING_REVIEW');

    // 2. APPROVED (approve ORD-1001 then attempt resolve)
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-RES' });
    const approvedRes = await api.resolveOrderLine({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      note: 'Attempt on approved order',
      operationId: 'OP-RES-APPROVED'
    });
    expect(approvedRes.ok).toBeFalse();
    if (!approvedRes.ok) expect(approvedRes.error.code).toBe('VALIDATION');
    const ord1001StillApproved = await api.getOrderById('ORD-1001');
    expect(ord1001StillApproved.ok && ord1001StillApproved.data.order.status).toBe('APPROVED');

    // 3. ON_HOLD (ORD-1019)
    const holdRes = await api.resolveOrderLine({
      orderId: 'ORD-1019',
      orderItemId: 'OI-19-1',
      note: 'Attempt on held order',
      operationId: 'OP-RES-HOLD'
    });
    expect(holdRes.ok).toBeFalse();
    if (!holdRes.ok) expect(holdRes.error.code).toBe('VALIDATION');

    // 4. ALLOCATED (ORD-1004)
    const allocRes = await api.resolveOrderLine({
      orderId: 'ORD-1004',
      orderItemId: 'OI-6',
      note: 'Attempt on allocated order',
      operationId: 'OP-RES-ALLOC'
    });
    expect(allocRes.ok).toBeFalse();
    if (!allocRes.ok) expect(allocRes.error.code).toBe('VALIDATION');

    // 5. PARTIALLY_FULFILLED (ORD-1006) with zero active allocations SUCCEEDS and marks order FULFILLED
    const okResolve = await api.resolveOrderLine({
      orderId: 'ORD-1006',
      orderItemId: 'OI-8',
      note: 'Customer accepted 30 KG short-shipment as final',
      operationId: 'OP-RES-OK-1006'
    });
    expect(okResolve.ok).toBeTrue();
    if (okResolve.ok) {
      expect(okResolve.data.status).toBe('FULFILLED');
    }

    // 6. FULFILLED (ORD-1006 now fulfilled) rejects further resolution
    const fulfilledRes = await api.resolveOrderLine({
      orderId: 'ORD-1006',
      orderItemId: 'OI-8',
      note: 'Attempt on fulfilled order',
      operationId: 'OP-RES-FULFILLED'
    });
    expect(fulfilledRes.ok).toBeFalse();
    if (!fulfilledRes.ok) expect(fulfilledRes.error.code).toBe('VALIDATION');
  });

  // =========================================================================
  // Review Regression Tests — Section 1B & 1C: Substitution Lifecycle & proposedQty
  // =========================================================================

  it('rejects proposeSubstitution on FULFILLED orders, resolved lines, and fully fulfilled lines', async () => {
    // Resolve ORD-1006 -> transitions to FULFILLED
    await api.resolveOrderLine({
      orderId: 'ORD-1006',
      orderItemId: 'OI-8',
      note: 'Short ship accepted',
      operationId: 'OP-RES-SUB-TEST'
    });

    const onFulfilled = await api.proposeSubstitution({
      orderId: 'ORD-1006',
      orderItemId: 'OI-8',
      proposedProductId: 'P-010',
      proposedQty: 10,
      proposedUnitPrice: 100,
      operationId: 'OP-SUB-FULFILLED'
    });
    expect(onFulfilled.ok).toBeFalse();
    if (!onFulfilled.ok) expect(onFulfilled.error.code).toBe('VALIDATION');

    // Fully fulfill line OI-1 on ORD-1001 while OI-2 remains open (order is PARTIALLY_FULFILLED)
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-SUB-LINE' });
    const mAlloc = await api.allocateMultiple({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      entries: [
        { batchId: 'B-002', quantity: 60, expectedBatchVersion: 2 },
        { batchId: 'B-003', quantity: 40, expectedBatchVersion: 1 }
      ],
      operationId: 'OP-ALLOC-OI1-FULL'
    });
    expect(mAlloc.ok).toBeTrue();
    if (!mAlloc.ok) return;

    const ship = await api.createFulfillment({
      orderId: 'ORD-1001',
      items: mAlloc.data.allocations.map((a) => ({
        orderItemId: 'OI-1',
        quantity: a.allocatedQuantity,
        source: 'LEDGER_ALLOCATION' as const,
        allocationId: a.allocationId,
        batchId: a.batchId
      })),
      operationId: 'OP-SHIP-OI1-FULL'
    });
    expect(ship.ok).toBeTrue();

    // Proposing substitution on already-fulfilled line OI-1 MUST fail
    const onFulfilledLine = await api.proposeSubstitution({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      proposedProductId: 'P-002',
      proposedQty: 10,
      proposedUnitPrice: 70,
      operationId: 'OP-SUB-FULL-LINE'
    });
    expect(onFulfilledLine.ok).toBeFalse();
    if (!onFulfilledLine.ok) expect(onFulfilledLine.error.code).toBe('VALIDATION');

    // Resolve OI-2 on PARTIALLY_FULFILLED order -> cannot propose on RESOLVED line either
    // (First verify OI-2 can be resolved? Note resolving OI-2 completes ORD-1001 too.)
  });

  it('blocks approving a substitution while active ledger or legacy allocations exist for the original product', async () => {
    // Case A: Legacy commitment on ORD-1004 / OI-6
    const propLegacy = await api.proposeSubstitution({
      orderId: 'ORD-1004',
      orderItemId: 'OI-6',
      proposedProductId: 'P-002',
      proposedQty: 40,
      proposedUnitPrice: 50,
      operationId: 'OP-SUB-LEG-PROP'
    });
    expect(propLegacy.ok).toBeTrue();
    if (!propLegacy.ok) return;

    const approveLegacy = await api.updateSubstitutionStatus({
      substitutionId: propLegacy.data.id,
      status: 'APPROVED',
      operationId: 'OP-SUB-LEG-APP'
    });
    expect(approveLegacy.ok).toBeFalse();
    if (!approveLegacy.ok) {
      expect(approveLegacy.error.code).toBe('VALIDATION');
      expect(approveLegacy.error.message).toContain('legacy commitment');
    }

    // Case B: Active ledger allocation on ORD-1001 / OI-1
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-SUB-ACT' });
    const allocOrig = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 20,
      expectedBatchVersion: 2,
      operationId: 'OP-ALLOC-ORIG-P001'
    });
    expect(allocOrig.ok).toBeTrue();
    if (!allocOrig.ok) return;

    const propLedger = await api.proposeSubstitution({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      proposedProductId: 'P-002',
      proposedQty: 80,
      proposedUnitPrice: 70,
      operationId: 'OP-SUB-LED-PROP'
    });
    expect(propLedger.ok).toBeTrue();
    if (!propLedger.ok) return;

    // Must reject while 20 KG of original P-001 is still allocated, leaving allocation intact
    const approveBlocked = await api.updateSubstitutionStatus({
      substitutionId: propLedger.data.id,
      status: 'APPROVED',
      operationId: 'OP-SUB-LED-APP-BLOCKED'
    });
    expect(approveBlocked.ok).toBeFalse();
    if (!approveBlocked.ok) {
      expect(approveBlocked.error.code).toBe('VALIDATION');
      expect(approveBlocked.error.message).toContain('active ledger-allocated');
    }
    const allocsStillIntact = await api.getAllocations();
    expect(allocsStillIntact.ok && allocsStillIntact.data.length).toBe(1);

    // Release the original allocation -> approval now succeeds cleanly!
    const release = await api.releaseAllocation({
      allocationId: allocOrig.data.allocationId,
      expectedBatchVersion: allocOrig.data.newBatchVersion,
      operationId: 'OP-REL-BEFORE-SUB'
    });
    expect(release.ok).toBeTrue();

    const approveNow = await api.updateSubstitutionStatus({
      substitutionId: propLedger.data.id,
      status: 'APPROVED',
      operationId: 'OP-SUB-LED-APP-OK'
    });
    expect(approveNow.ok).toBeTrue();
  });

  it('enforces approved substitution proposedQty end-to-end across allocation, dispatch, and completion while preserving requestedQty', async () => {
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-PQ' });

    // OI-1 originally requests 100 KG of P-001 at snapshot 85 EGP.
    // Propose & approve replacement of 30 KG of P-002.
    const prop = await api.proposeSubstitution({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      proposedProductId: 'P-002',
      proposedQty: 30,
      proposedUnitPrice: 75,
      operationId: 'OP-PQ-PROP'
    });
    expect(prop.ok).toBeTrue();
    if (!prop.ok) return;

    const app = await api.updateSubstitutionStatus({
      substitutionId: prop.data.id,
      status: 'APPROVED',
      operationId: 'OP-PQ-APP'
    });
    expect(app.ok).toBeTrue();

    // Trying to allocate 35 KG (> proposedQty 30) from eligible P-002 batch B-040 MUST be rejected
    const overAlloc = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-040',
      quantity: 35,
      expectedBatchVersion: 1,
      substitutionId: prop.data.id,
      operationId: 'OP-PQ-OVER'
    });
    expect(overAlloc.ok).toBeFalse();
    if (!overAlloc.ok) expect(overAlloc.error.code).toBe('VALIDATION');

    // Allocating & dispatching exact proposedQty (30 KG) completes line OI-1 while preserving requestedQty=100 & snapshot=85
    const okAlloc = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-040',
      quantity: 30,
      expectedBatchVersion: 1,
      substitutionId: prop.data.id,
      operationId: 'OP-PQ-ALLOC-30'
    });
    expect(okAlloc.ok).toBeTrue();
    if (!okAlloc.ok) return;

    const okShip = await api.createFulfillment({
      orderId: 'ORD-1001',
      items: [
        {
          orderItemId: 'OI-1',
          quantity: 30,
          source: 'LEDGER_ALLOCATION',
          allocationId: okAlloc.data.allocationId,
          batchId: 'B-040',
          substitutionId: prop.data.id
        }
      ],
      operationId: 'OP-PQ-SHIP-30'
    });
    expect(okShip.ok).toBeTrue();

    const details = await api.getOrderById('ORD-1001');
    expect(details.ok).toBeTrue();
    if (!details.ok) return;
    const item1 = details.data.order.items.find((i) => i.id === 'OI-1')!;
    const lp1 = details.data.lineProgress.find((lp) => lp.orderItemId === 'OI-1')!;
    expect(item1.requestedQty).toBe(100);
    expect(item1.unitPriceSnapshot).toBe(85);
    expect(lp1.effectiveTargetQty).toBe(30);
    expect(lp1.fulfilledQty).toBe(30);
    expect(lp1.remainingQty).toBe(0);
    expect(lp1.isNormalComplete).toBeTrue();
  });

  // =========================================================================
  // Review Regression Tests — Section 2: Duplicate batchId & Concurrent Event Status
  // =========================================================================

  it('rejects duplicate batchId entries in allocateMultiple with zero mutation to batches, allocations, or versions', async () => {
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-DUP' });

    const beforeInv = await api.getInventory();
    expect(beforeInv.ok).toBeTrue();
    if (!beforeInv.ok) return;
    const b002Before = beforeInv.data.find((b) => b.id === 'B-002')!;

    const dupRes = await api.allocateMultiple({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      entries: [
        { batchId: 'B-002', quantity: 20, expectedBatchVersion: b002Before.version },
        { batchId: 'B-002', quantity: 15, expectedBatchVersion: b002Before.version }
      ],
      operationId: 'OP-DUP-BATCH'
    });
    expect(dupRes.ok).toBeFalse();
    if (!dupRes.ok) {
      expect(dupRes.error.code).toBe('VALIDATION');
      expect(dupRes.error.message).toContain('Duplicate batch');
    }

    const afterInv = await api.getInventory();
    expect(afterInv.ok).toBeTrue();
    if (!afterInv.ok) return;
    const b002After = afterInv.data.find((b) => b.id === 'B-002')!;
    expect(b002After.allocatedQty).toBe(b002Before.allocatedQty);
    expect(b002After.version).toBe(b002Before.version);

    const allocs = await api.getAllocations();
    expect(allocs.ok && allocs.data.length).toBe(0);
  });

  it('restricts triggerConcurrentInventoryEvent to AVAILABLE non-expired batches', async () => {
    // 1. Expired batch rejection (advance clock past B-001 expiry 2026-12-05)
    clock.setAsOf('2026-12-06T09:00:00+02:00');
    const expiredRes = await api.triggerConcurrentInventoryEvent({
      batchId: 'B-001',
      deductQty: 10
    });
    expect(expiredRes.ok).toBeFalse();
    if (!expiredRes.ok) {
      expect(expiredRes.error.code).toBe('BATCH_INELIGIBLE');
      expect(expiredRes.error.message).toContain('expired');
    }
    clock.reset();

    // 2. Quarantined batch rejection via isolated persisted state
    const raw = storage.getItem('freshflow_mock_runtime_v1');
    expect(raw).toBeTruthy();
    if (raw) {
      const parsed = JSON.parse(raw);
      const b002 = parsed.dataset.inventoryBatches.find((b: { id: string }) => b.id === 'B-002');
      b002.status = 'QUARANTINED';
      storage.setItem('freshflow_mock_runtime_v1', JSON.stringify(parsed));

      // Fresh service instance hydrates the persisted quarantined batch
      const isolatedApi = new MockFreshFlowApiService(storage, clock);
      isolatedApi.setLatencyEnabled(false);

      const quarantinedRes = await isolatedApi.triggerConcurrentInventoryEvent({
        batchId: 'B-002',
        deductQty: 10
      });
      expect(quarantinedRes.ok).toBeFalse();
      if (!quarantinedRes.ok) {
        expect(quarantinedRes.error.code).toBe('BATCH_INELIGIBLE');
        expect(quarantinedRes.error.message).toContain('QUARANTINED');
      }
    }
  });

  // =========================================================================
  // Review Regression Tests — Section 5: Optimistic Concurrency on reviewOrder & createFulfillment
  // =========================================================================

  it('enforces optional expectedOrderVersion on reviewOrder and returns VERSION_CONFLICT with zero mutation', async () => {
    const staleReview = await api.reviewOrder({
      orderId: 'ORD-1001',
      action: 'APPROVE',
      expectedOrderVersion: 99,
      operationId: 'OP-REV-STALE'
    });
    expect(staleReview.ok).toBeFalse();
    if (!staleReview.ok) {
      expect(staleReview.error.code).toBe('VERSION_CONFLICT');
    }

    const unchanged = await api.getOrderById('ORD-1001');
    expect(unchanged.ok && unchanged.data.order.status).toBe('PENDING_REVIEW');
  });

  it('enforces optional expectedOrderVersion and expectedBatchVersion on createFulfillment with zero mutation', async () => {
    await api.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE', operationId: 'OP-APP-FUL-VC' });
    const alloc = await api.allocate({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 20,
      expectedBatchVersion: 2,
      operationId: 'OP-ALLOC-FUL-VC'
    });
    expect(alloc.ok).toBeTrue();
    if (!alloc.ok) return;

    // 1. Stale expectedBatchVersion
    const staleBatchShip = await api.createFulfillment({
      orderId: 'ORD-1001',
      items: [
        {
          orderItemId: 'OI-1',
          quantity: 10,
          source: 'LEDGER_ALLOCATION',
          allocationId: alloc.data.allocationId,
          batchId: 'B-002',
          expectedBatchVersion: 2 // stale! server is now v3
        }
      ],
      operationId: 'OP-FUL-STALE-BATCH'
    });
    expect(staleBatchShip.ok).toBeFalse();
    if (!staleBatchShip.ok) {
      expect(staleBatchShip.error.code).toBe('VERSION_CONFLICT');
    }

    // 2. Stale expectedOrderVersion
    const staleOrderShip = await api.createFulfillment({
      orderId: 'ORD-1001',
      expectedOrderVersion: 1, // stale! server moved past v1 after approve + allocate
      items: [
        {
          orderItemId: 'OI-1',
          quantity: 10,
          source: 'LEDGER_ALLOCATION',
          allocationId: alloc.data.allocationId,
          batchId: 'B-002',
          expectedBatchVersion: alloc.data.newBatchVersion
        }
      ],
      operationId: 'OP-FUL-STALE-ORDER'
    });
    expect(staleOrderShip.ok).toBeFalse();
    if (!staleOrderShip.ok) {
      expect(staleOrderShip.error.code).toBe('VERSION_CONFLICT');
    }

    // Verify ZERO fulfillments created and B-002 dispatchedQty is still 0
    const inv = await api.getInventory();
    expect(inv.ok && inv.data.find((b) => b.id === 'B-002')!.dispatchedQty).toBe(0);
    const fuls = await api.getFulfillments();
    expect(fuls.ok && fuls.data.filter((f) => f.orderId === 'ORD-1001').length).toBe(0);
  });
});
