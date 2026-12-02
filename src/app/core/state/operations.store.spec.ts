import { TestBed } from '@angular/core/testing';
import { FRESHFLOW_API } from '../api/freshflow-api.contract';
import { MockFreshFlowApiService } from '../api/mock-freshflow-api.service';
import { OperationsStore } from './operations.store';

describe('OperationsStore', () => {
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

  it('synchronizes dashboard summary, inventory batches, and order rows across modules after mutations', async () => {
    const initialPending = store.dashboardSummary().pendingReviewCount;
    const b002InitialAvail = store
      .enrichedBatches()
      .find((b) => b.batch.id === 'B-002')!.metrics.availableQty;
    expect(b002InitialAvail).toBe(60);

    const rev = await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });
    expect(rev.ok).toBeTrue();
    expect(store.dashboardSummary().pendingReviewCount).toBe(initialPending - 1);
    expect(store.orderById().get('ORD-1001')?.status).toBe('APPROVED');

    const alloc = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 30,
      expectedBatchVersion: 2
    });
    expect(alloc.ok).toBeTrue();

    // Inventory projection updated
    const b002After = store.enrichedBatches().find((b) => b.batch.id === 'B-002')!;
    expect(b002After.metrics.availableQty).toBe(30);
    expect(b002After.batch.allocatedQty).toBe(50);

    // Order list row projection updated
    const ordRow = store.orderRows().find((r) => r.order.id === 'ORD-1001')!;
    expect(ordRow.totalLedgerAllocatedQty).toBe(30);
    expect(ordRow.order.status).toBe('PARTIALLY_ALLOCATED');
  });

  it('ignores stale slower search responses via RxJS switchMap (Scenario #9)', async () => {
    // Enable deterministic stale search delay: shorter queries take longer (e.g., 1-2 chars = 250ms, longer = 20ms)
    store.setStaleSearchDelayEnabled(true);

    // Fire slow earlier query first ('ORD-10' -> matches many), then immediately fire fast newer query ('ORD-1005')
    store.searchOrders({ search: 'ORD-10' });
    store.searchOrders({ search: 'ORD-1005' });

    // Wait long enough for BOTH underlying API promises to settle
    await new Promise((resolve) => setTimeout(resolve, 650));

    // The faster newer query ('ORD-1005') MUST win and must NOT be overwritten by the slower earlier query
    const results = store.filteredOrders();
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('ORD-1005');
    expect(store.ordersSearching()).toBeFalse();
  });

  it('tracks explicit mutation lifecycle phases (pending -> conflict / error / success)', async () => {
    // Trigger conflict on B-002 without refreshing client view
    await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });
    await store.triggerConcurrentInventoryEvent({ batchId: 'B-002', deductQty: 5 });

    // Client still thinks B-002 is v2
    const staleVersion = store.batchById().get('B-002')!.version;
    expect(staleVersion).toBe(2);

    const conflict = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 10,
      expectedBatchVersion: staleVersion
    });
    expect(conflict.ok).toBeFalse();
    expect(store.mutation().phase).toBe('conflict');
    expect(store.mutation().conflictBatch?.id).toBe('B-002');
    expect(store.mutation().conflictBatch?.version).toBe(3);

    // Refresh authoritative state -> client now sees v3 -> retry succeeds
    await store.refreshAll();
    expect(store.batchById().get('B-002')!.version).toBe(3);

    const retry = await store.allocateSingle({
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      batchId: 'B-002',
      quantity: 10,
      expectedBatchVersion: 3
    });
    expect(retry.ok).toBeTrue();
    expect(store.mutation().phase).toBe('success');
  });

  it('blocks duplicate concurrent writes for the same dedupe key', async () => {
    api.setLatencyEnabled(true);

    const firstPromise = store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });
    const duplicateResult = await store.reviewOrder({ orderId: 'ORD-1001', action: 'APPROVE' });

    expect(duplicateResult.ok).toBeFalse();
    if (!duplicateResult.ok) {
      expect(duplicateResult.error.code).toBe('VALIDATION');
      expect(duplicateResult.error.message).toContain('already in progress');
    }

    const firstResult = await firstPromise;
    expect(firstResult.ok).toBeTrue();
  });
});
