import seedData from '../api/seed-data.json';
import { Customer, FreshFlowSeedDataset, InventoryBatch } from '../models';
import {
  annotateFefoRecommendations,
  applyAllocationToBatch,
  applyLedgerDispatchToBatch,
  applyReleaseToBatch,
  calculateBatchMetrics,
  checkExpectedVersion,
  evaluateBatchEligibility,
  evaluateBatchExpiryAsOf,
  hydrateInventoryBatch,
  validateEligibleMultiBatchAllocationPlan,
  validateMultiBatchAllocationPlan,
  validateSingleBatchAllocationRequest
} from './inventory.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;
const AS_OF = seed.meta.asOf;

function getBatch(id: string): InventoryBatch {
  const found = seed.inventoryBatches.find((b) => b.id === id);
  if (!found) {
    throw new Error(`Missing seed batch ${id}`);
  }
  return hydrateInventoryBatch(found);
}

function getCustomer(id: string): Customer {
  const found = seed.customers.find((c) => c.id === id);
  if (!found) {
    throw new Error(`Missing seed customer ${id}`);
  }
  return found;
}

describe('inventory.rules', () => {
  describe('Verification Scenario #1 — Inventory arithmetic & invariants', () => {
    it('satisfies 0 <= availableQty <= receivedQty - allocatedQty across all 60 seed batches', () => {
      expect(seed.inventoryBatches.length).toBe(60);

      for (const rawBatch of seed.inventoryBatches) {
        const batch = hydrateInventoryBatch(rawBatch);
        const metrics = calculateBatchMetrics(batch);

        expect(metrics.isInvariantValid).toBeTrue();
        expect(metrics.availableQty).toBe(
          batch.receivedQty - batch.allocatedQty - batch.dispatchedQty
        );
        expect(metrics.availableQty).toBeGreaterThanOrEqual(0);
        expect(metrics.availableQty).toBeLessThanOrEqual(
          batch.receivedQty - batch.allocatedQty
        );
      }
    });

    it('detects invariant violation when allocated + dispatched exceeds received', () => {
      const invalidBatch: InventoryBatch = {
        ...getBatch('B-001'),
        receivedQty: 100,
        allocatedQty: 70,
        dispatchedQty: 40
      };

      const metrics = calculateBatchMetrics(invalidBatch);
      expect(metrics.isInvariantValid).toBeFalse();
      expect(metrics.availableQty).toBe(0);
      expect(metrics.invariantViolation).toContain('cannot be negative');
    });

    it('rejects NaN, Infinity, and -Infinity on receivedQty, allocatedQty, and dispatchedQty and always yields finite availableQty', () => {
      const nonFiniteValues = [NaN, Infinity, -Infinity];
      const base = getBatch('B-002');

      for (const badVal of nonFiniteValues) {
        const cases: InventoryBatch[] = [
          { ...base, receivedQty: badVal },
          { ...base, allocatedQty: badVal },
          { ...base, dispatchedQty: badVal }
        ];

        for (const badBatch of cases) {
          const metrics = calculateBatchMetrics(badBatch);
          expect(metrics.isInvariantValid).toBeFalse();
          expect(Number.isFinite(metrics.availableQty)).toBeTrue();
          expect(metrics.availableQty).toBe(0);
          expect(metrics.invariantViolation).toContain('must be a finite number');
        }
      }
    });
  });

  describe('Verification Scenario #4 — Shelf-life eligibility at requestedDeliveryDate & asOf expiry visibility', () => {
    it('marks B-001 ineligible for ORD-1001 (delivery 2026-12-04, CUST-001 min 3 days) with exact reason', () => {
      const b001 = getBatch('B-001'); // expires 2026-12-05
      const cust001 = getCustomer('CUST-001'); // min 3 days

      const result = evaluateBatchEligibility(b001, cust001, '2026-12-04', AS_OF);

      expect(result.eligible).toBeFalse();
      expect(result.expiryAsOf.remainingDaysAsOf).toBe(4);
      expect(result.remainingDaysAtDelivery).toBe(1);
      expect(result.reasons.map((r) => r.code)).toEqual(['INSUFFICIENT_SHELF_LIFE']);
      expect(result.reasons[0].message).toContain('2026-12-05');
      expect(result.reasons[0].message).toContain('1 day(s) remaining at delivery 2026-12-04');
      expect(result.reasons[0].message).toContain('at least 3 remaining day(s)');
    });

    it('marks B-002 and B-003 eligible for ORD-1001 and ranks eligible batches with advisory FEFO only', () => {
      const cust001 = getCustomer('CUST-001');
      const evaluations = [getBatch('B-001'), getBatch('B-003'), getBatch('B-002')].map((b) =>
        evaluateBatchEligibility(b, cust001, '2026-12-04', AS_OF)
      );

      const ranked = annotateFefoRecommendations(evaluations);
      const b001Eval = ranked.find((r) => r.batch.id === 'B-001')!;
      const b002Eval = ranked.find((r) => r.batch.id === 'B-002')!;
      const b003Eval = ranked.find((r) => r.batch.id === 'B-003')!;

      expect(b001Eval.eligible).toBeFalse();
      expect(b001Eval.fefoRank).toBeNull();
      expect(b002Eval.eligible).toBeTrue();
      expect(b002Eval.fefoRank).toBe(1);
      expect(b003Eval.eligible).toBeTrue();
      expect(b003Eval.fefoRank).toBe(2);
    });

    it('marks B-006 (expired before delivery) and B-055 (3d < 5d) ineligible for ORD-1002 while B-019 (5d) is eligible', () => {
      const cust002 = getCustomer('CUST-002'); // min 5 days, ORD-1002 delivery 2026-12-06

      const b006 = evaluateBatchEligibility(getBatch('B-006'), cust002, '2026-12-06', AS_OF);
      const b055 = evaluateBatchEligibility(getBatch('B-055'), cust002, '2026-12-06', AS_OF);
      const b019 = evaluateBatchEligibility(getBatch('B-019'), cust002, '2026-12-06', AS_OF);

      expect(b006.eligible).toBeFalse();
      expect(b006.reasons.map((r) => r.code)).toContain('EXPIRED_BY_DELIVERY');

      expect(b055.eligible).toBeFalse();
      expect(b055.remainingDaysAtDelivery).toBe(3);
      expect(b055.reasons.map((r) => r.code)).toContain('INSUFFICIENT_SHELF_LIFE');

      expect(b019.eligible).toBeTrue();
      expect(b019.remainingDaysAtDelivery).toBe(5);
    });

    it('evaluates current warehouse expiry warnings against meta.asOf', () => {
      const b009Status = evaluateBatchExpiryAsOf(getBatch('B-009'), AS_OF); // 2026-12-02 = 1d
      const b001Status = evaluateBatchExpiryAsOf(getBatch('B-001'), AS_OF); // 2026-12-05 = 4d
      const b004Status = evaluateBatchExpiryAsOf(getBatch('B-004'), AS_OF); // 2027-01-10 = 40d

      expect(b009Status.alertLevel).toBe('CRITICAL');
      expect(b009Status.remainingDaysAsOf).toBe(1);
      expect(b001Status.alertLevel).toBe('WARNING');
      expect(b001Status.remainingDaysAsOf).toBe(4);
      expect(b004Status.alertLevel).toBe('OK');
    });
  });

  describe('Verification Scenarios #2 & #3 — Multi-batch allocation & insufficient stock', () => {
    it('validates multi-batch allocation across B-002 (60) and B-003 (40) for 100 KG line without exceeding cap', () => {
      const plan = validateMultiBatchAllocationPlan(100, [
        { batch: getBatch('B-002'), quantity: 60 },
        { batch: getBatch('B-003'), quantity: 40 }
      ]);

      expect(plan.valid).toBeTrue();
      expect(plan.totalRequestedQty).toBe(100);
      expect(plan.errors).toEqual([]);
    });

    it('rejects multi-batch allocation exceeding requested line cap or batch available stock', () => {
      const overCapPlan = validateMultiBatchAllocationPlan(100, [
        { batch: getBatch('B-002'), quantity: 60 },
        { batch: getBatch('B-003'), quantity: 50 }
      ]);
      expect(overCapPlan.valid).toBeFalse();
      expect(overCapPlan.errors.some((e) => e.includes('exceeds remaining unallocated'))).toBeTrue();

      const overBatchPlan = validateMultiBatchAllocationPlan(100, [
        { batch: getBatch('B-002'), quantity: 65 } // only 60 available
      ]);
      expect(overBatchPlan.valid).toBeFalse();
      expect(overBatchPlan.errors.some((e) => e.includes('only 60 is available'))).toBeTrue();
    });

    it('prevents negative inventory when requested allocation exceeds batch available stock', () => {
      const b002 = getBatch('B-002'); // received 80, allocated 20, avail 60
      const outcome = applyAllocationToBatch(b002, 61);

      expect(outcome.ok).toBeFalse();
      if (!outcome.ok) {
        expect(outcome.code).toBe('INSUFFICIENT_STOCK');
      }
      expect(calculateBatchMetrics(b002).availableQty).toBe(60);
    });

    it('rejects unavailable batch statuses and insufficient shelf life at the domain/API validation boundary', () => {
      const cust001 = getCustomer('CUST-001'); // min 3d, ORD-1001 delivery 2026-12-04

      // 1. Insufficient shelf life (B-001 expires 2026-12-05 -> 1d at delivery 2026-12-04 < 3d)
      const shelfLifeCheck = validateSingleBatchAllocationRequest(
        getBatch('B-001'),
        cust001,
        '2026-12-04',
        AS_OF,
        20,
        100
      );
      expect(shelfLifeCheck.ok).toBeFalse();
      if (!shelfLifeCheck.ok) {
        expect(shelfLifeCheck.code).toBe('BATCH_INELIGIBLE');
        expect(shelfLifeCheck.message).toContain('requires at least 3 remaining day(s)');
      }

      // 2. Unavailable batch status (QUARANTINED)
      const quarantinedBatch: InventoryBatch = {
        ...getBatch('B-002'),
        status: 'QUARANTINED'
      };
      const statusCheck = validateSingleBatchAllocationRequest(
        quarantinedBatch,
        cust001,
        '2026-12-04',
        AS_OF,
        20,
        100
      );
      expect(statusCheck.ok).toBeFalse();
      if (!statusCheck.ok) {
        expect(statusCheck.code).toBe('BATCH_INELIGIBLE');
        expect(statusCheck.message).toContain('status QUARANTINED');
      }

      // 3. Invalid inventory invariant rejected before allocation
      const corruptedBatch: InventoryBatch = {
        ...getBatch('B-002'),
        allocatedQty: 90 // exceeds receivedQty 80
      };
      const invariantCheck = validateSingleBatchAllocationRequest(
        corruptedBatch,
        cust001,
        '2026-12-04',
        AS_OF,
        10,
        100
      );
      expect(invariantCheck.ok).toBeFalse();
      if (!invariantCheck.ok) {
        expect(invariantCheck.code).toBe('VALIDATION');
        expect(invariantCheck.message).toContain('cannot be negative');
      }

      // 4. Full multi-batch eligibility plan rejects mix containing ineligible B-001 or QUARANTINED batch
      const ineligiblePlan = validateEligibleMultiBatchAllocationPlan(
        100,
        [
          { batch: getBatch('B-001'), quantity: 20 },
          { batch: quarantinedBatch, quantity: 30 }
        ],
        cust001,
        '2026-12-04',
        AS_OF
      );
      expect(ineligiblePlan.valid).toBeFalse();
      expect(ineligiblePlan.errors.some((e) => e.includes('requires at least 3 remaining day(s)'))).toBeTrue();
      expect(ineligiblePlan.errors.some((e) => e.includes('status QUARANTINED'))).toBeTrue();

      // 5. Full multi-batch eligibility plan accepts eligible B-002 + B-003 for ORD-1001
      const validPlan = validateEligibleMultiBatchAllocationPlan(
        100,
        [
          { batch: getBatch('B-002'), quantity: 60 },
          { batch: getBatch('B-003'), quantity: 40 }
        ],
        cust001,
        '2026-12-04',
        AS_OF
      );
      expect(validPlan.valid).toBeTrue();
      expect(validPlan.errors).toEqual([]);
    });

    it('rejects NaN, Infinity, -Infinity, and negative remainingLineCap in single-batch and multi-batch validators', () => {
      const cust001 = getCustomer('CUST-001');
      const b002 = getBatch('B-002');
      const invalidCaps = [NaN, Infinity, -Infinity, -1, -50];

      for (const badCap of invalidCaps) {
        const singleResult = validateSingleBatchAllocationRequest(
          b002,
          cust001,
          '2026-12-04',
          AS_OF,
          10,
          badCap
        );
        expect(singleResult.ok).toBeFalse();
        if (!singleResult.ok) {
          expect(singleResult.code).toBe('VALIDATION');
          expect(singleResult.message).toContain('finite non-negative');
        }

        const multiResult = validateMultiBatchAllocationPlan(badCap, [
          { batch: b002, quantity: 10 }
        ]);
        expect(multiResult.valid).toBeFalse();
        expect(
          multiResult.errors.some((e) => e.includes('finite non-negative'))
        ).toBeTrue();

        const eligibleMultiResult = validateEligibleMultiBatchAllocationPlan(
          badCap,
          [{ batch: b002, quantity: 10 }],
          cust001,
          '2026-12-04',
          AS_OF
        );
        expect(eligibleMultiResult.valid).toBeFalse();
        expect(
          eligibleMultiResult.errors.some((e) => e.includes('finite non-negative'))
        ).toBeTrue();
      }
    });
  });

  describe('Atomic allocation, release & ledger dispatch accounting', () => {
    it('keeps receivedQty immutable and ensures dispatched stock never returns to availableQty', () => {
      const initial = getBatch('B-002'); // received 80, allocated 20, dispatched 0, avail 60, v2

      // Step 1: Allocate 40 KG
      const allocOutcome = applyAllocationToBatch(initial, 40);
      expect(allocOutcome.ok).toBeTrue();
      if (!allocOutcome.ok) return;

      expect(allocOutcome.batch.receivedQty).toBe(80);
      expect(allocOutcome.batch.allocatedQty).toBe(60);
      expect(allocOutcome.batch.dispatchedQty).toBe(0);
      expect(allocOutcome.batch.version).toBe(3);
      expect(allocOutcome.metrics.availableQty).toBe(20);

      // Step 2: Dispatch 25 KG from allocated stock
      const dispatchOutcome = applyLedgerDispatchToBatch(allocOutcome.batch, 25);
      expect(dispatchOutcome.ok).toBeTrue();
      if (!dispatchOutcome.ok) return;

      expect(dispatchOutcome.batch.receivedQty).toBe(80);
      expect(dispatchOutcome.batch.allocatedQty).toBe(35);
      expect(dispatchOutcome.batch.dispatchedQty).toBe(25);
      expect(dispatchOutcome.batch.version).toBe(4);
      // Available stays 20 (80 - 35 - 25), NOT 45! Dispatched stock never becomes available again.
      expect(dispatchOutcome.metrics.availableQty).toBe(20);
      expect(dispatchOutcome.metrics.availableQty).toBeLessThanOrEqual(
        dispatchOutcome.batch.receivedQty - dispatchOutcome.batch.allocatedQty
      );

      // Step 3: Release remaining 15 KG from our allocation (only un-dispatched allocated stock can be released)
      const releaseOutcome = applyReleaseToBatch(dispatchOutcome.batch, 15);
      expect(releaseOutcome.ok).toBeTrue();
      if (!releaseOutcome.ok) return;

      expect(releaseOutcome.batch.receivedQty).toBe(80);
      expect(releaseOutcome.batch.allocatedQty).toBe(20);
      expect(releaseOutcome.batch.dispatchedQty).toBe(25);
      expect(releaseOutcome.metrics.availableQty).toBe(35); // 80 - 20 - 25 = 35 (dispatched 25 stays permanently consumed)
    });

    it('rejects dispatching more than currently allocated stock', () => {
      const b003 = getBatch('B-003'); // allocated 0
      const outcome = applyLedgerDispatchToBatch(b003, 10);

      expect(outcome.ok).toBeFalse();
      if (!outcome.ok) {
        expect(outcome.code).toBe('INSUFFICIENT_STOCK');
      }
    });

    it('rejects release and ledger dispatch on already-invalid batches without mutating state', () => {
      const invalidBatches: InventoryBatch[] = [
        { ...getBatch('B-002'), receivedQty: 80, allocatedQty: 50, dispatchedQty: 40 }, // available -10
        { ...getBatch('B-002'), dispatchedQty: -5 },
        { ...getBatch('B-002'), receivedQty: NaN },
        { ...getBatch('B-002'), allocatedQty: Infinity }
      ];

      for (const invalidBatch of invalidBatches) {
        const snapshot = { ...invalidBatch };

        const releaseOutcome = applyReleaseToBatch(invalidBatch, 5);
        expect(releaseOutcome.ok).toBeFalse();
        if (!releaseOutcome.ok) {
          expect(releaseOutcome.code).toBe('VALIDATION');
        }
        expect(invalidBatch).toEqual(snapshot);

        const dispatchOutcome = applyLedgerDispatchToBatch(invalidBatch, 5);
        expect(dispatchOutcome.ok).toBeFalse();
        if (!dispatchOutcome.ok) {
          expect(dispatchOutcome.code).toBe('VALIDATION');
        }
        expect(invalidBatch).toEqual(snapshot);
      }
    });

    it('detects version conflicts via checkExpectedVersion before business mutations', () => {
      expect(checkExpectedVersion('B-001', 3, 3)).toEqual({ ok: true });

      const stale = checkExpectedVersion('B-001', 3, 4);
      expect(stale.ok).toBeFalse();
      if (!stale.ok) {
        expect(stale.code).toBe('VERSION_CONFLICT');
        expect(stale.expectedVersion).toBe(3);
        expect(stale.currentVersion).toBe(4);
      }

      const invalidExpected = checkExpectedVersion('B-001', NaN, 3);
      expect(invalidExpected.ok).toBeFalse();
    });
  });
});
