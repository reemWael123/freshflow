import seedData from '../api/seed-data.json';
import {
  FreshFlowSeedDataset,
  Fulfillment,
  Order,
  OrderAllocation,
  SubstitutionRequest
} from '../models';
import {
  canMarkOrderFulfilled,
  canTransitionOrderStatus,
  computeRemainingLedgerAllocation,
  computeRemainingLegacyAllocation,
  deriveAllOrderLineProgress,
  deriveOrderStatusAfterAllocationChange,
  deriveOrderStatusAfterFulfillmentOrResolution,
  DISPATCH_SOURCE_PRIORITY,
  isFulfillmentDispatched,
  resolveFulfillmentItemSource,
  validateNewDispatchForLine,
  validateNewLedgerAllocationForLine
} from './order-lifecycle.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;
const PRE_ALLOCATED_SEED_IDS = new Set(
  seed.orders.filter((o) => o.status === 'ALLOCATED').map((o) => o.id)
);

function getOrder(id: string): Order {
  return seed.orders.find((o) => o.id === id)!;
}

describe('order-lifecycle.rules', () => {
  describe('Explicit order status transitions', () => {
    it('allows valid workflow transitions and rejects invalid jumps', () => {
      expect(canTransitionOrderStatus('PENDING_REVIEW', 'APPROVED').allowed).toBeTrue();
      expect(canTransitionOrderStatus('PENDING_REVIEW', 'ON_HOLD').allowed).toBeTrue();
      expect(canTransitionOrderStatus('APPROVED', 'PARTIALLY_ALLOCATED').allowed).toBeTrue();
      expect(canTransitionOrderStatus('PARTIALLY_ALLOCATED', 'ALLOCATED').allowed).toBeTrue();
      expect(canTransitionOrderStatus('ALLOCATED', 'PARTIALLY_FULFILLED').allowed).toBeTrue();
      expect(canTransitionOrderStatus('PARTIALLY_FULFILLED', 'FULFILLED').allowed).toBeTrue();

      expect(canTransitionOrderStatus('PENDING_REVIEW', 'FULFILLED').allowed).toBeFalse();
      expect(canTransitionOrderStatus('ON_HOLD', 'ALLOCATED').allowed).toBeFalse();
      expect(canTransitionOrderStatus('FULFILLED', 'PARTIALLY_FULFILLED').allowed).toBeFalse();
    });
  });

  describe('Verification Scenario #7 — Partial fulfillment & completion guard', () => {
    it('preserves requestedQty, accumulates shipments, and keeps ORD-1006 PARTIALLY_FULFILLED until remainingQty reaches 0', () => {
      const ord1006 = getOrder('ORD-1006'); // OI-8: requested 50, fulfilled 30
      const seedFulfillments = seed.fulfillments.filter((f) => f.orderId === 'ORD-1006');

      const initialProgress = deriveAllOrderLineProgress(
        ord1006,
        [],
        seedFulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      );

      expect(initialProgress[0].requestedQty).toBe(50);
      expect(initialProgress[0].fulfilledQty).toBe(30);
      expect(initialProgress[0].remainingQty).toBe(20);
      expect(initialProgress[0].unallocatedRemainingQty).toBe(20);
      expect(initialProgress[0].isOverFulfilled).toBeFalse();
      expect(initialProgress[0].hasIntegrityIssues).toBeFalse();
      expect(canMarkOrderFulfilled(initialProgress)).toBeFalse();

      const ledgerAllocation: OrderAllocation[] = [
        {
          id: 'ALLOC-1006-1',
          orderId: 'ORD-1006',
          orderItemId: 'OI-8',
          batchId: 'B-059',
          productId: 'P-009',
          quantity: 20,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:30:00+02:00',
          operationId: 'op-1006-1'
        }
      ];

      // Second partial shipment of 10 -> still PARTIALLY_FULFILLED (40/50 fulfilled, 10 remaining)
      const secondShipment: Fulfillment = {
        id: 'FUL-002',
        orderId: 'ORD-1006',
        shipmentNo: 2,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T10:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-8',
            productId: 'P-009',
            qty: 10,
            source: 'LEDGER_ALLOCATION',
            batchId: 'B-059',
            allocationId: 'ALLOC-1006-1'
          }
        ]
      };
      const afterSecond = deriveAllOrderLineProgress(
        ord1006,
        ledgerAllocation,
        [...seedFulfillments, secondShipment],
        [],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(afterSecond[0].requestedQty).toBe(50);
      expect(afterSecond[0].fulfilledQty).toBe(40);
      expect(afterSecond[0].remainingQty).toBe(10);
      expect(afterSecond[0].ledgerAllocatedQty).toBe(10);
      expect(afterSecond[0].isNormalComplete).toBeFalse();
      expect(
        deriveOrderStatusAfterFulfillmentOrResolution('PARTIALLY_FULFILLED', afterSecond)
      ).toBe('PARTIALLY_FULFILLED');

      // Third shipment of final 10 -> FULFILLED (50/50)
      const thirdShipment: Fulfillment = {
        ...secondShipment,
        id: 'FUL-003',
        shipmentNo: 3
      };
      const afterThird = deriveAllOrderLineProgress(
        ord1006,
        ledgerAllocation,
        [...seedFulfillments, secondShipment, thirdShipment],
        [],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(afterThird[0].fulfilledQty).toBe(50);
      expect(afterThird[0].remainingQty).toBe(0);
      expect(afterThird[0].overFulfilledQty).toBe(0);
      expect(afterThird[0].isOverFulfilled).toBeFalse();
      expect(afterThird[0].isNormalComplete).toBeTrue();
      expect(afterThird[0].hasIntegrityIssues).toBeFalse();
      expect(canMarkOrderFulfilled(afterThird)).toBeTrue();
      expect(
        deriveOrderStatusAfterFulfillmentOrResolution('PARTIALLY_FULFILLED', afterThird)
      ).toBe('FULFILLED');
    });

    it('allows FULFILLED when remaining unfulfillable line is explicitly RESOLVED and has no integrity issues', () => {
      const ord1006Resolved: Order = {
        ...getOrder('ORD-1006'),
        items: [
          {
            ...getOrder('ORD-1006').items[0],
            resolutionStatus: 'RESOLVED',
            resolutionNote: 'Customer waived remaining 20 KG'
          }
        ]
      };
      const seedFulfillments = seed.fulfillments.filter((f) => f.orderId === 'ORD-1006');
      const progress = deriveAllOrderLineProgress(
        ord1006Resolved,
        [],
        seedFulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      );

      expect(progress[0].remainingQty).toBe(20);
      expect(progress[0].isNormalComplete).toBeFalse();
      expect(progress[0].isCompleteOrResolved).toBeTrue();
      expect(canMarkOrderFulfilled(progress)).toBeTrue();
      expect(
        deriveOrderStatusAfterFulfillmentOrResolution('PARTIALLY_FULFILLED', progress)
      ).toBe('FULFILLED');
    });
  });

  describe('Over-fulfillment detection & completion guard', () => {
    it('1. marks an exactly fulfilled line as normal complete without over-fulfillment', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'ALLOCATED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-EX-1',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 100,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-ex-1'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-EX-1',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 100,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-EX-1'
            }
          ]
        }
      ];

      const oi1 = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        fulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];

      expect(oi1.requestedQty).toBe(100);
      expect(oi1.fulfilledQty).toBe(100);
      expect(oi1.remainingQty).toBe(0);
      expect(oi1.overFulfilledQty).toBe(0);
      expect(oi1.isOverFulfilled).toBeFalse();
      expect(oi1.isNormalComplete).toBeTrue();
      expect(oi1.isCompleteOrResolved).toBeTrue();
      expect(oi1.hasIntegrityIssues).toBeFalse();
    });

    it('2. distinguishes partially fulfilled quantity from complete and over-fulfilled states', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'PARTIALLY_FULFILLED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-PF-1',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 60,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-pf-1'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-PF-1',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 40,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-PF-1'
            }
          ]
        }
      ];

      const oi1 = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        fulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];

      expect(oi1.requestedQty).toBe(100);
      expect(oi1.fulfilledQty).toBe(40);
      expect(oi1.remainingQty).toBe(60);
      expect(oi1.overFulfilledQty).toBe(0);
      expect(oi1.isOverFulfilled).toBeFalse();
      expect(oi1.isNormalComplete).toBeFalse();
      expect(oi1.isCompleteOrResolved).toBeFalse();
      expect(oi1.hasIntegrityIssues).toBeFalse();
    });

    it('3. detects single-shipment over-fulfillment (120 dispatched vs 100 requested), blocks completion, allocation, and dispatch, and preserves history', () => {
      const ord1002 = getOrder('ORD-1002'); // Single line OI-3: requested 80
      const singleLine100: Order = {
        ...ord1002,
        status: 'PARTIALLY_FULFILLED',
        items: [{ ...ord1002.items[0], requestedQty: 100 }]
      };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-OV-1',
          orderId: singleLine100.id,
          orderItemId: 'OI-3',
          batchId: 'B-007',
          productId: 'P-005',
          quantity: 120,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-ov-1'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-OV-1',
          orderId: singleLine100.id,
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-3',
              productId: 'P-005',
              qty: 120,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-007',
              allocationId: 'ALLOC-OV-1'
            }
          ]
        }
      ];

      const progressList = deriveAllOrderLineProgress(
        singleLine100,
        allocations,
        fulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      );
      const line = progressList[0];

      expect(line.requestedQty).toBe(100);
      expect(line.fulfilledQty).toBe(120);
      expect(line.remainingQty).toBe(0);
      expect(line.overFulfilledQty).toBe(20);
      expect(line.isOverFulfilled).toBeTrue();
      expect(line.hasIntegrityIssues).toBeTrue();
      expect(line.integrityIssues.map((i) => i.code)).toContain('OVER_FULFILLED');
      expect(line.isNormalComplete).toBeFalse();
      expect(line.isCompleteOrResolved).toBeFalse();
      expect(line.unallocatedRemainingQty).toBe(0);
      expect(line.dispatchableLedgerQty).toBe(0);
      expect(line.dispatchableLegacyQty).toBe(0);

      // Cannot be marked FULFILLED, even if line is marked RESOLVED
      expect(canMarkOrderFulfilled(progressList)).toBeFalse();
      expect(
        deriveOrderStatusAfterFulfillmentOrResolution('PARTIALLY_FULFILLED', progressList)
      ).toBe('PARTIALLY_FULFILLED');

      // Further allocation and dispatch blocked
      expect(validateNewLedgerAllocationForLine(line, 5).allowed).toBeFalse();
      expect(validateNewLedgerAllocationForLine(line, 5).reason).toContain('over-fulfilled');
      expect(validateNewDispatchForLine(line, 'LEDGER_ALLOCATION', 5).allowed).toBeFalse();
      expect(validateNewDispatchForLine(line, 'LEDGER_ALLOCATION', 5).reason).toContain(
        'over-fulfilled'
      );

      // Historical fulfillment record preserved unchanged
      expect(fulfillments[0].items[0].qty).toBe(120);
    });

    it('4. detects over-fulfillment when multiple shipments aggregate above requestedQty (60 + 55 = 115 > 100)', () => {
      const ord1002 = getOrder('ORD-1002');
      const order100: Order = {
        ...ord1002,
        status: 'PARTIALLY_FULFILLED',
        items: [{ ...ord1002.items[0], requestedQty: 100 }]
      };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-M-1',
          orderId: order100.id,
          orderItemId: 'OI-3',
          batchId: 'B-007',
          productId: 'P-005',
          quantity: 60,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-m-1'
        },
        {
          id: 'ALLOC-M-2',
          orderId: order100.id,
          orderItemId: 'OI-3',
          batchId: 'B-019',
          productId: 'P-005',
          quantity: 55,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:10:00+02:00',
          operationId: 'op-m-2'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-AGG-1',
          orderId: order100.id,
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-3',
              productId: 'P-005',
              qty: 60,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-007',
              allocationId: 'ALLOC-M-1'
            }
          ]
        },
        {
          id: 'FUL-AGG-2',
          orderId: order100.id,
          shipmentNo: 2,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T11:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-3',
              productId: 'P-005',
              qty: 55,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-019',
              allocationId: 'ALLOC-M-2'
            }
          ]
        }
      ];

      const progressList = deriveAllOrderLineProgress(order100, allocations, fulfillments, []);
      expect(progressList[0].requestedQty).toBe(100);
      expect(progressList[0].fulfilledQty).toBe(115);
      expect(progressList[0].remainingQty).toBe(0);
      expect(progressList[0].overFulfilledQty).toBe(15);
      expect(progressList[0].isOverFulfilled).toBeTrue();
      expect(canMarkOrderFulfilled(progressList)).toBeFalse();
    });

    it('5. detects over-fulfillment involving both legacy and ledger sources (25 legacy + 20 ledger = 45 > 40)', () => {
      const ord1004 = getOrder('ORD-1004'); // OI-6: requestedQty = 40
      const legacyOverrides = new Map<string, number>([['OI-6', 25]]);
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-MIX-OV',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 20,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-mix-ov'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-MIX-OV-1',
          orderId: 'ORD-1004',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 25,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        },
        {
          id: 'FUL-MIX-OV-2',
          orderId: 'ORD-1004',
          shipmentNo: 2,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T11:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 20,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-008',
              allocationId: 'ALLOC-MIX-OV'
            }
          ]
        }
      ];

      const progressList = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        allocations,
        fulfillments,
        [],
        new Set<string>(),
        legacyOverrides
      );

      expect(progressList[0].requestedQty).toBe(40);
      expect(progressList[0].fulfilledQty).toBe(45);
      expect(progressList[0].remainingQty).toBe(0);
      expect(progressList[0].overFulfilledQty).toBe(5);
      expect(progressList[0].isOverFulfilled).toBeTrue();
      expect(canMarkOrderFulfilled(progressList)).toBeFalse();
      expect(validateNewDispatchForLine(progressList[0], 'LEGACY_ALLOCATION', 1).allowed).toBeFalse();
    });

    it('6. detects over-fulfillment combined with an approved substitution while preserving original product and requestedQty', () => {
      const ord1003 = { ...getOrder('ORD-1003'), status: 'PARTIALLY_FULFILLED' as const };
      // OI-4: P-008 requestedQty = 20; SUB-001 approved to P-007
      const approvedSub: SubstitutionRequest = {
        ...seed.substitutionRequests[0],
        status: 'APPROVED'
      };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-SUB-OV',
          orderId: 'ORD-1003',
          orderItemId: 'OI-4',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 25,
          substitutionId: 'SUB-001',
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-sub-ov'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-SUB-OV',
          orderId: 'ORD-1003',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-4',
              productId: 'P-007',
              qty: 25,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-008',
              allocationId: 'ALLOC-SUB-OV',
              substitutionId: 'SUB-001'
            }
          ]
        }
      ];

      const progressList = deriveAllOrderLineProgress(
        ord1003,
        allocations,
        fulfillments,
        [approvedSub]
      );
      const oi4 = progressList[0];

      expect(oi4.requestedProductId).toBe('P-008');
      expect(oi4.effectiveProductId).toBe('P-007');
      expect(oi4.activeSubstitutionId).toBe('SUB-001');
      expect(oi4.requestedQty).toBe(20);
      expect(oi4.fulfilledQty).toBe(25);
      expect(oi4.remainingQty).toBe(0);
      expect(oi4.overFulfilledQty).toBe(5);
      expect(oi4.isOverFulfilled).toBeTrue();
      expect(oi4.isCompleteOrResolved).toBeFalse();
      expect(canMarkOrderFulfilled(progressList)).toBeFalse();
    });
  });

  describe('Legacy pre-seeded allocations, ledger reconciliation & data integrity', () => {
    it('recognizes ORD-1004 as legacy unknown-provenance allocation and rejects overlapping ledger allocations', () => {
      const ord1004 = getOrder('ORD-1004'); // ALLOCATED, 40 KG P-007

      const progress = deriveAllOrderLineProgress(
        ord1004,
        [],
        [],
        [],
        PRE_ALLOCATED_SEED_IDS
      );

      expect(progress[0].legacyAllocatedQty).toBe(40);
      expect(progress[0].ledgerAllocatedQty).toBe(0);
      expect(progress[0].unallocatedRemainingQty).toBe(0);
      expect(progress[0].dispatchableLegacyQty).toBe(40);
      expect(progress[0].hasLegacyUnknownProvenance).toBeTrue();

      const legacyPartial: Fulfillment = {
        id: 'FUL-LEG-1',
        orderId: 'ORD-1004',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T11:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-6',
            productId: 'P-007',
            qty: 25,
            source: 'LEGACY_ALLOCATION',
            batchId: null
          }
        ]
      };
      const afterPartialLegacy = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        [],
        [legacyPartial],
        [],
        PRE_ALLOCATED_SEED_IDS
      );

      expect(afterPartialLegacy[0].fulfilledQty).toBe(25);
      expect(afterPartialLegacy[0].remainingQty).toBe(15);
      expect(afterPartialLegacy[0].legacyAllocatedQty).toBe(15);
      expect(afterPartialLegacy[0].unallocatedRemainingQty).toBe(0);

      const overlapInitial = validateNewLedgerAllocationForLine(progress[0], 5);
      expect(overlapInitial.allowed).toBeFalse();
      expect(overlapInitial.reason).toContain('covered by existing legacy allocation');

      const overlapAfterPartial = validateNewLedgerAllocationForLine(afterPartialLegacy[0], 5);
      expect(overlapAfterPartial.allowed).toBeFalse();
      expect(overlapAfterPartial.reason).toContain('covered by existing legacy allocation');
    });

    it('tracks non-overlapping partial legacy and ledger allocations across partial fulfillments from both sources with exact single deduction', () => {
      expect(DISPATCH_SOURCE_PRIORITY).toBe('LEDGER_FIRST');

      const ord1004 = getOrder('ORD-1004'); // OI-6: requestedQty = 40
      const legacyOverrides = new Map<string, number>([['OI-6', 15]]);
      const initialLedgerAllocs: OrderAllocation[] = [
        {
          id: 'ALLOC-1',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 10,
          substitutionId: null,
          allocatedAt: '2026-12-01T10:00:00+02:00',
          operationId: 'op-non-overlap-1'
        }
      ];

      const initial = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_ALLOCATED' },
        initialLedgerAllocs,
        [],
        [],
        new Set<string>(),
        legacyOverrides
      )[0];

      expect(initial.remainingQty).toBe(40);
      expect(initial.legacyAllocatedQty).toBe(15);
      expect(initial.ledgerAllocatedQty).toBe(10);
      expect(initial.totalActiveAllocatedQty).toBe(25);
      expect(initial.unallocatedRemainingQty).toBe(15);
      expect(validateNewLedgerAllocationForLine(initial, 15).allowed).toBeTrue();
      expect(validateNewLedgerAllocationForLine(initial, 16).allowed).toBeFalse();

      const legacyShipment: Fulfillment = {
        id: 'FUL-S1',
        orderId: 'ORD-1004',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T11:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-6',
            productId: 'P-007',
            qty: 10,
            source: 'LEGACY_ALLOCATION',
            batchId: null
          }
        ]
      };

      const afterLegacyDispatch = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        initialLedgerAllocs,
        [legacyShipment],
        [],
        new Set<string>(),
        legacyOverrides
      )[0];

      expect(afterLegacyDispatch.fulfilledQty).toBe(10);
      expect(afterLegacyDispatch.remainingQty).toBe(30);
      expect(afterLegacyDispatch.legacyAllocatedQty).toBe(5);
      expect(afterLegacyDispatch.ledgerAllocatedQty).toBe(10);
      expect(afterLegacyDispatch.unallocatedRemainingQty).toBe(15);

      const ledgerShipment: Fulfillment = {
        id: 'FUL-S2',
        orderId: 'ORD-1004',
        shipmentNo: 2,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T12:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-6',
            productId: 'P-007',
            qty: 6,
            source: 'LEDGER_ALLOCATION',
            batchId: 'B-008',
            allocationId: 'ALLOC-1'
          }
        ]
      };

      const afterBothDispatches = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        initialLedgerAllocs,
        [legacyShipment, ledgerShipment],
        [],
        new Set<string>(),
        legacyOverrides
      )[0];

      expect(afterBothDispatches.fulfilledQty).toBe(16);
      expect(afterBothDispatches.remainingQty).toBe(24);
      expect(afterBothDispatches.legacyAllocatedQty).toBe(5);
      expect(afterBothDispatches.ledgerAllocatedQty).toBe(4);
      expect(afterBothDispatches.totalActiveAllocatedQty).toBe(9);
      expect(afterBothDispatches.unallocatedRemainingQty).toBe(15);
      expect(afterBothDispatches.hasIntegrityIssues).toBeFalse();
    });

    it('reduces active ledger allocation on partial ledger dispatch (100 requested, 50 allocated, 20 dispatched -> 30 active, 80 remaining)', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'PARTIALLY_FULFILLED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-1001-1',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 50,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:30:00+02:00',
          operationId: 'op-ledger-1'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-1001-1',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 20,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-1001-1'
            }
          ]
        }
      ];

      const ledgerSummary = computeRemainingLedgerAllocation('OI-1', allocations, fulfillments);
      expect(ledgerSummary.valid).toBeTrue();
      expect(ledgerSummary.totalRemainingLedgerQty).toBe(30);
      expect(ledgerSummary.remainingByAllocationId.get('ALLOC-1001-1')).toBe(30);

      const oi1Progress = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        fulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];

      expect(oi1Progress.requestedQty).toBe(100);
      expect(oi1Progress.fulfilledQty).toBe(20);
      expect(oi1Progress.remainingQty).toBe(80);
      expect(oi1Progress.ledgerAllocatedQty).toBe(30);
      expect(oi1Progress.unallocatedRemainingQty).toBe(50);
      expect(oi1Progress.hasIntegrityIssues).toBeFalse();
    });

    it('tracks multiple partial dispatches from the same ledger source across multiple allocations accurately', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'PARTIALLY_FULFILLED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-A',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 30,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:10:00+02:00',
          operationId: 'op-a'
        },
        {
          id: 'ALLOC-B',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-003',
          productId: 'P-001',
          quantity: 20,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:20:00+02:00',
          operationId: 'op-b'
        }
      ];
      const fulfillments: Fulfillment[] = [
        {
          id: 'FUL-M1',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 12,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-A'
            }
          ]
        },
        {
          id: 'FUL-M2',
          orderId: 'ORD-1001',
          shipmentNo: 2,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T11:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 18,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-A'
            },
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 5,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-003',
              allocationId: 'ALLOC-B'
            }
          ]
        }
      ];

      const summary = computeRemainingLedgerAllocation('OI-1', allocations, fulfillments);
      expect(summary.valid).toBeTrue();
      expect(summary.remainingByAllocationId.get('ALLOC-A')).toBe(0);
      expect(summary.remainingByAllocationId.get('ALLOC-B')).toBe(15);
      expect(summary.totalRemainingLedgerQty).toBe(15);

      const progress = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        fulfillments,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];

      expect(progress.fulfilledQty).toBe(35);
      expect(progress.remainingQty).toBe(65);
      expect(progress.ledgerAllocatedQty).toBe(15);
      expect(progress.unallocatedRemainingQty).toBe(50);
    });

    it('tracks multiple partial dispatches from the same legacy source accurately', () => {
      const ord1004 = getOrder('ORD-1004');
      const legacyShipments: Fulfillment[] = [
        {
          id: 'FUL-L1',
          orderId: 'ORD-1004',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 15,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        },
        {
          id: 'FUL-L2',
          orderId: 'ORD-1004',
          shipmentNo: 2,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T11:30:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 10,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        }
      ];

      const progress = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        [],
        legacyShipments,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];

      expect(progress.fulfilledQty).toBe(25);
      expect(progress.remainingQty).toBe(15);
      expect(progress.legacyAllocatedQty).toBe(15);
      expect(progress.ledgerAllocatedQty).toBe(0);
      expect(progress.hasIntegrityIssues).toBeFalse();
      expect(validateNewLedgerAllocationForLine(progress, 1).allowed).toBeFalse();
    });

    it('exposes unknown or missing allocationId references as UNMATCHED_ALLOCATION_REFERENCE without silently draining other allocations', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'PARTIALLY_FULFILLED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-KNOWN',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 30,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-known'
        }
      ];
      const unmatchedFulfillments: Fulfillment[] = [
        {
          id: 'FUL-UNMATCHED-1',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 10,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-DOES-NOT-EXIST'
            }
          ]
        }
      ];

      const summary = computeRemainingLedgerAllocation(
        'OI-1',
        allocations,
        unmatchedFulfillments
      );
      expect(summary.valid).toBeFalse();
      expect(summary.integrityIssues.map((i) => i.code)).toEqual([
        'UNMATCHED_ALLOCATION_REFERENCE'
      ]);
      // Known allocation must NOT be silently drained by an unmatched reference
      expect(summary.remainingByAllocationId.get('ALLOC-KNOWN')).toBe(30);

      const progress = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        unmatchedFulfillments,
        []
      )[0];
      expect(progress.hasIntegrityIssues).toBeTrue();
      expect(progress.fulfilledQty).toBe(10);
      expect(progress.remainingQty).toBe(90);
      // Fail closed: blocks further allocation, dispatch, and completion
      expect(progress.unallocatedRemainingQty).toBe(0);
      expect(progress.dispatchableLedgerQty).toBe(0);
      expect(validateNewLedgerAllocationForLine(progress, 5).allowed).toBeFalse();
      expect(validateNewDispatchForLine(progress, 'LEDGER_ALLOCATION', 5).allowed).toBeFalse();
    });

    it('exposes per-allocation over-dispatch as ALLOCATION_OVER_DISPATCHED', () => {
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-SMALL',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 20,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-small'
        }
      ];
      const overDispatch: Fulfillment[] = [
        {
          id: 'FUL-OVER-ALLOC',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 25,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-SMALL'
            }
          ]
        }
      ];

      const summary = computeRemainingLedgerAllocation('OI-1', allocations, overDispatch);
      expect(summary.valid).toBeFalse();
      expect(summary.integrityIssues.map((i) => i.code)).toEqual([
        'ALLOCATION_OVER_DISPATCHED'
      ]);
      expect(summary.remainingByAllocationId.get('ALLOC-SMALL')).toBe(0);
    });

    it('ignores PENDING and CANCELLED fulfillments so non-dispatched records never reduce remaining quantities or active allocations', () => {
      const ord1001 = { ...getOrder('ORD-1001'), status: 'PARTIALLY_ALLOCATED' as const };
      const allocations: OrderAllocation[] = [
        {
          id: 'ALLOC-STAT-1',
          orderId: 'ORD-1001',
          orderItemId: 'OI-1',
          batchId: 'B-002',
          productId: 'P-001',
          quantity: 50,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-stat-1'
        }
      ];
      const nonDispatched: Fulfillment[] = [
        {
          id: 'FUL-PENDING',
          orderId: 'ORD-1001',
          shipmentNo: 1,
          status: 'PENDING',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 20,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-STAT-1'
            }
          ]
        },
        {
          id: 'FUL-CANCELLED',
          orderId: 'ORD-1001',
          shipmentNo: 2,
          status: 'CANCELLED',
          dispatchedAt: '2026-12-01T10:30:00+02:00',
          items: [
            {
              orderItemId: 'OI-1',
              productId: 'P-001',
              qty: 15,
              source: 'LEDGER_ALLOCATION',
              batchId: 'B-002',
              allocationId: 'ALLOC-STAT-1'
            }
          ]
        }
      ];

      expect(isFulfillmentDispatched(nonDispatched[0])).toBeFalse();
      expect(isFulfillmentDispatched(nonDispatched[1])).toBeFalse();

      const ledgerSummary = computeRemainingLedgerAllocation('OI-1', allocations, nonDispatched);
      expect(ledgerSummary.valid).toBeTrue();
      expect(ledgerSummary.totalRemainingLedgerQty).toBe(50);

      const progress = deriveAllOrderLineProgress(
        ord1001,
        allocations,
        nonDispatched,
        [],
        PRE_ALLOCATED_SEED_IDS
      )[0];
      expect(progress.fulfilledQty).toBe(0);
      expect(progress.remainingQty).toBe(100);
      expect(progress.ledgerAllocatedQty).toBe(50);
      expect(progress.unallocatedRemainingQty).toBe(50);

      const ord1004 = getOrder('ORD-1004');
      const pendingLegacy: Fulfillment[] = [
        {
          id: 'FUL-LEG-PEND',
          orderId: 'ORD-1004',
          shipmentNo: 1,
          status: 'PENDING',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 20,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        }
      ];
      expect(computeRemainingLegacyAllocation(40, 'OI-6', pendingLegacy).remainingLegacyQty).toBe(
        40
      );
    });

    it('classifies undefined source with an allocationId as LEDGER_ALLOCATION and historical records without allocationId as LEGACY_ALLOCATION', () => {
      expect(
        resolveFulfillmentItemSource({
          orderItemId: 'OI-6',
          productId: 'P-007',
          qty: 6,
          allocationId: 'ALLOC-1'
        })
      ).toBe('LEDGER_ALLOCATION');

      expect(
        resolveFulfillmentItemSource({
          orderItemId: 'OI-8',
          productId: 'P-009',
          qty: 30
        })
      ).toBe('LEGACY_ALLOCATION');

      const ord1004 = getOrder('ORD-1004');
      const legacyOverrides = new Map<string, number>([['OI-6', 15]]);
      const ledgerAllocs: OrderAllocation[] = [
        {
          id: 'ALLOC-1',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 10,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-compat-1'
        }
      ];
      const compatFulfillment: Fulfillment = {
        id: 'FUL-COMPAT-1',
        orderId: 'ORD-1004',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T11:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-6',
            productId: 'P-007',
            qty: 6,
            allocationId: 'ALLOC-1'
          }
        ]
      };

      const progress = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        ledgerAllocs,
        [compatFulfillment],
        [],
        new Set<string>(),
        legacyOverrides
      )[0];

      expect(progress.fulfilledQty).toBe(6);
      expect(progress.remainingQty).toBe(34);
      expect(progress.ledgerAllocatedQty).toBe(4);
      expect(progress.legacyAllocatedQty).toBe(15);
      expect(progress.hasIntegrityIssues).toBeFalse();
    });

    it('distinguishes valid zero quantities from NaN, Infinity, -Infinity, negative, and missing quantities and fails closed on corruption', () => {
      const ord1004 = getOrder('ORD-1004');
      const legacyOverrides = new Map<string, number>([['OI-6', 15]]);
      const validZeroAllocation: OrderAllocation[] = [
        {
          id: 'ALLOC-ZERO',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 0,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-zero'
        }
      ];
      const validZeroFulfillment: Fulfillment[] = [
        {
          id: 'FUL-ZERO',
          orderId: 'ORD-1004',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T09:30:00+02:00',
          items: [
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: 0,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            }
          ]
        }
      ];

      // Valid zero must NOT produce integrity errors
      const zeroProgress = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_ALLOCATED' },
        validZeroAllocation,
        validZeroFulfillment,
        [],
        new Set<string>(),
        legacyOverrides
      )[0];
      expect(zeroProgress.hasIntegrityIssues).toBeFalse();
      expect(zeroProgress.integrityIssues).toEqual([]);
      expect(zeroProgress.fulfilledQty).toBe(0);
      expect(zeroProgress.remainingQty).toBe(40);
      expect(zeroProgress.legacyAllocatedQty).toBe(15);

      // Invalid values: NaN, Infinity, -Infinity, negative, missing (undefined)
      const invalidAllocations: OrderAllocation[] = [
        {
          id: 'ALLOC-VALID',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 10,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:00:00+02:00',
          operationId: 'op-valid'
        },
        {
          id: 'ALLOC-NAN',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: NaN,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:05:00+02:00',
          operationId: 'op-nan'
        },
        {
          id: 'ALLOC-NEG',
          orderId: 'ORD-1004',
          orderItemId: 'OI-6',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: -5,
          substitutionId: null,
          allocatedAt: '2026-12-01T09:10:00+02:00',
          operationId: 'op-neg'
        }
      ];

      const mixedCorruptFulfillments: Fulfillment[] = [
        {
          id: 'FUL-CORRUPT',
          orderId: 'ORD-1004',
          shipmentNo: 1,
          status: 'DISPATCHED',
          dispatchedAt: '2026-12-01T10:00:00+02:00',
          items: [
            { orderItemId: 'OI-6', productId: 'P-007', qty: NaN, source: 'LEGACY_ALLOCATION', batchId: null },
            { orderItemId: 'OI-6', productId: 'P-007', qty: Infinity, source: 'LEGACY_ALLOCATION', batchId: null },
            { orderItemId: 'OI-6', productId: 'P-007', qty: -Infinity, source: 'LEDGER_ALLOCATION', allocationId: 'ALLOC-VALID', batchId: 'B-008' },
            { orderItemId: 'OI-6', productId: 'P-007', qty: -10, source: 'LEDGER_ALLOCATION', allocationId: 'ALLOC-VALID', batchId: 'B-008' },
            {
              orderItemId: 'OI-6',
              productId: 'P-007',
              qty: undefined as unknown as number,
              source: 'LEGACY_ALLOCATION',
              batchId: null
            },
            // Valid records alongside corrupted ones
            { orderItemId: 'OI-6', productId: 'P-007', qty: 5, source: 'LEGACY_ALLOCATION', batchId: null },
            { orderItemId: 'OI-6', productId: 'P-007', qty: 4, source: 'LEDGER_ALLOCATION', allocationId: 'ALLOC-VALID', batchId: 'B-008' }
          ]
        }
      ];

      const legacyResult = computeRemainingLegacyAllocation(15, 'OI-6', mixedCorruptFulfillments);
      expect(legacyResult.valid).toBeFalse();
      expect(legacyResult.dispatchedLegacyQty).toBe(5);
      expect(legacyResult.remainingLegacyQty).toBe(10);
      expect(legacyResult.integrityIssues.length).toBe(3); // NaN, Infinity, undefined

      const ledgerResult = computeRemainingLedgerAllocation(
        'OI-6',
        invalidAllocations,
        mixedCorruptFulfillments
      );
      expect(ledgerResult.valid).toBeFalse();
      expect(ledgerResult.dispatchedLedgerQty).toBe(4);
      expect(ledgerResult.totalRemainingLedgerQty).toBe(6);
      expect(
        ledgerResult.integrityIssues.filter((i) => i.code === 'INVALID_ALLOCATION_QTY').length
      ).toBe(2);
      expect(
        ledgerResult.integrityIssues.filter((i) => i.code === 'INVALID_FULFILLMENT_QTY').length
      ).toBe(2);

      const corruptedProgress = deriveAllOrderLineProgress(
        { ...ord1004, status: 'PARTIALLY_FULFILLED' },
        invalidAllocations,
        mixedCorruptFulfillments,
        [],
        new Set<string>(),
        legacyOverrides
      );
      const line = corruptedProgress[0];

      // Must expose integrity failure explicitly AND fail closed (no accidental allocation/dispatch/completion)
      expect(line.hasIntegrityIssues).toBeTrue();
      expect(line.integrityIssues.length).toBe(7);
      expect(Number.isFinite(line.fulfilledQty)).toBeTrue();
      expect(Number.isFinite(line.remainingQty)).toBeTrue();
      expect(line.fulfilledQty).toBe(9);
      expect(line.remainingQty).toBe(31);
      expect(line.unallocatedRemainingQty).toBe(0);
      expect(line.dispatchableLedgerQty).toBe(0);
      expect(line.dispatchableLegacyQty).toBe(0);
      expect(line.isCompleteOrResolved).toBeFalse();
      expect(canMarkOrderFulfilled(corruptedProgress)).toBeFalse();
      expect(validateNewLedgerAllocationForLine(line, 1).allowed).toBeFalse();
      expect(validateNewDispatchForLine(line, 'LEDGER_ALLOCATION', 1).allowed).toBeFalse();
    });

    it('derives PARTIALLY_ALLOCATED and switches effectiveProductId on approved substitution without mutating original productId', () => {
      const ord1003 = { ...getOrder('ORD-1003'), status: 'APPROVED' as const };
      const approvedSub: SubstitutionRequest = {
        ...seed.substitutionRequests[0],
        status: 'APPROVED'
      };
      const partialAlloc: OrderAllocation[] = [
        {
          id: 'ALLOC-1',
          orderId: 'ORD-1003',
          orderItemId: 'OI-4',
          batchId: 'B-008',
          productId: 'P-007',
          quantity: 20,
          substitutionId: 'SUB-001',
          allocatedAt: '2026-12-01T10:00:00+02:00',
          operationId: 'op-1'
        }
      ];

      const progress = deriveAllOrderLineProgress(
        ord1003,
        partialAlloc,
        [],
        [approvedSub],
        PRE_ALLOCATED_SEED_IDS
      );

      expect(progress[0].requestedProductId).toBe('P-008');
      expect(progress[0].effectiveProductId).toBe('P-007');
      expect(progress[0].activeSubstitutionId).toBe('SUB-001');
      expect(progress[0].requestedQty).toBe(20);
      expect(progress[0].effectiveTargetQty).toBe(20);
      expect(deriveOrderStatusAfterAllocationChange('APPROVED', progress)).toBe(
        'PARTIALLY_ALLOCATED'
      );
    });

    it('enforces approved substitution proposedQty < requestedQty while preserving original requestedQty', () => {
      const ord1003 = { ...getOrder('ORD-1003'), status: 'APPROVED' as const };
      const reducedSub: SubstitutionRequest = {
        ...seed.substitutionRequests[0],
        requestedQty: 20,
        proposedQty: 15,
        status: 'APPROVED'
      };

      const before = deriveAllOrderLineProgress(ord1003, [], [], [reducedSub], PRE_ALLOCATED_SEED_IDS);
      expect(before[0].requestedQty).toBe(20);
      expect(before[0].effectiveTargetQty).toBe(15);
      expect(before[0].remainingQty).toBe(15);
      expect(before[0].unallocatedRemainingQty).toBe(15);

      // Cannot allocate 16 when approved proposedQty is 15
      expect(validateNewLedgerAllocationForLine(before[0], 16).allowed).toBeFalse();
      expect(validateNewLedgerAllocationForLine(before[0], 15).allowed).toBeTrue();

      const alloc15: OrderAllocation = {
        id: 'ALLOC-SUB-15',
        orderId: 'ORD-1003',
        orderItemId: 'OI-4',
        batchId: 'B-008',
        productId: 'P-007',
        quantity: 15,
        substitutionId: 'SUB-001',
        allocatedAt: '2026-12-01T10:00:00+02:00',
        operationId: 'op-sub-15'
      };
      const ful15: Fulfillment = {
        id: 'FUL-SUB-15',
        orderId: 'ORD-1003',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T11:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-4',
            productId: 'P-007',
            qty: 15,
            source: 'LEDGER_ALLOCATION',
            batchId: 'B-008',
            allocationId: 'ALLOC-SUB-15',
            substitutionId: 'SUB-001'
          }
        ]
      };

      const after = deriveAllOrderLineProgress(
        ord1003,
        [alloc15],
        [ful15],
        [reducedSub],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(after[0].requestedQty).toBe(20); // Original permanently preserved
      expect(after[0].effectiveTargetQty).toBe(15);
      expect(after[0].fulfilledQty).toBe(15);
      expect(after[0].remainingQty).toBe(0);
      expect(after[0].isNormalComplete).toBeTrue();
      expect(after[0].isOverFulfilled).toBeFalse();
    });

    it('enforces approved substitution proposedQty > requestedQty without false over-fulfillment', () => {
      const ord1003 = { ...getOrder('ORD-1003'), status: 'APPROVED' as const };
      const largerSub: SubstitutionRequest = {
        ...seed.substitutionRequests[0],
        requestedQty: 20,
        proposedQty: 25,
        status: 'APPROVED'
      };

      const alloc25: OrderAllocation = {
        id: 'ALLOC-SUB-25',
        orderId: 'ORD-1003',
        orderItemId: 'OI-4',
        batchId: 'B-008',
        productId: 'P-007',
        quantity: 25,
        substitutionId: 'SUB-001',
        allocatedAt: '2026-12-01T10:00:00+02:00',
        operationId: 'op-sub-25'
      };
      const ful25: Fulfillment = {
        id: 'FUL-SUB-25',
        orderId: 'ORD-1003',
        shipmentNo: 1,
        status: 'DISPATCHED',
        dispatchedAt: '2026-12-01T11:00:00+02:00',
        items: [
          {
            orderItemId: 'OI-4',
            productId: 'P-007',
            qty: 25,
            source: 'LEDGER_ALLOCATION',
            batchId: 'B-008',
            allocationId: 'ALLOC-SUB-25',
            substitutionId: 'SUB-001'
          }
        ]
      };

      const after = deriveAllOrderLineProgress(
        ord1003,
        [alloc25],
        [ful25],
        [largerSub],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(after[0].requestedQty).toBe(20);
      expect(after[0].effectiveTargetQty).toBe(25);
      expect(after[0].fulfilledQty).toBe(25);
      expect(after[0].remainingQty).toBe(0);
      expect(after[0].isNormalComplete).toBeTrue();
      expect(after[0].isOverFulfilled).toBeFalse();
    });

    it('combines prior original fulfilled qty with approved substitution proposedQty on partially fulfilled lines', () => {
      const ord1006 = getOrder('ORD-1006'); // OI-8: P-009, requestedQty=50, FUL-001 dispatched 30
      const ful001 = seed.fulfillments.filter((f) => f.orderId === 'ORD-1006');
      const partialSub: SubstitutionRequest = {
        id: 'SUB-PARTIAL-1',
        orderId: 'ORD-1006',
        orderItemId: 'OI-8',
        requestedProductId: 'P-009',
        proposedProductId: 'P-010',
        requestedQty: 50,
        proposedQty: 15,
        status: 'APPROVED',
        proposedUnitPrice: 180
      };

      const progress = deriveAllOrderLineProgress(
        ord1006,
        [],
        ful001,
        [partialSub],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(progress[0].requestedQty).toBe(50);
      expect(progress[0].effectiveTargetQty).toBe(45); // 30 original + 15 approved replacement
      expect(progress[0].fulfilledQty).toBe(30);
      expect(progress[0].remainingQty).toBe(15);
      expect(progress[0].unallocatedRemainingQty).toBe(15);
    });

    it('fails closed with INVALID_SUBSTITUTION_QTY when approved substitution has invalid proposedQty', () => {
      const ord1003 = { ...getOrder('ORD-1003'), status: 'APPROVED' as const };
      const corruptSub: SubstitutionRequest = {
        ...seed.substitutionRequests[0],
        proposedQty: NaN,
        status: 'APPROVED'
      };

      const progress = deriveAllOrderLineProgress(
        ord1003,
        [],
        [],
        [corruptSub],
        PRE_ALLOCATED_SEED_IDS
      );
      expect(progress[0].hasIntegrityIssues).toBeTrue();
      expect(progress[0].integrityIssues.some((i) => i.code === 'INVALID_SUBSTITUTION_QTY')).toBeTrue();
      expect(progress[0].unallocatedRemainingQty).toBe(0);
      expect(progress[0].isCompleteOrResolved).toBeFalse();
    });
  });
});
