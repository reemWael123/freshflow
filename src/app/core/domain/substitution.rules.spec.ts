import seedData from '../api/seed-data.json';
import { FreshFlowSeedDataset, Product, SubstitutionRequest } from '../models';
import {
  canTransitionSubstitutionStatus,
  evaluateSubstitution
} from './substitution.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;

function getProduct(id: string): Product {
  return seed.products.find((p) => p.id === id)!;
}

describe('substitution.rules (Verification Scenario #8)', () => {
  it('evaluates SUB-001 preserving original product & snapshot while flagging non-recommended substitute warning', () => {
    const sub001 = seed.substitutionRequests[0];
    const ord1003 = seed.orders.find((o) => o.id === 'ORD-1003')!;
    const oi4 = ord1003.items.find((i) => i.id === 'OI-4')!;

    const evaluation = evaluateSubstitution(
      sub001,
      oi4,
      getProduct('P-008'),
      getProduct('P-007')
    );

    expect(evaluation.requestedProduct.id).toBe('P-008');
    expect(evaluation.proposedProduct.id).toBe('P-007');
    expect(evaluation.originalUnitPriceSnapshot).toBe(120);
    expect(evaluation.originalLineTotal).toBe(2400);
    expect(evaluation.proposedLineTotal).toBe(1100);
    expect(evaluation.unitPriceDelta).toBe(-65);
    expect(evaluation.totalPriceImpact).toBe(-1300);
    expect(evaluation.isRecommendedSubstitute).toBeFalse();
    expect(evaluation.warningMessage).toContain('not listed');
    expect(evaluation.canDecideApproval).toBeTrue();
    expect(evaluation.canAllocateProposedProduct).toBeFalse();
    // Original order item remains completely untouched
    expect(oi4.productId).toBe('P-008');
    expect(oi4.unitPriceSnapshot).toBe(120);
  });

  it('recognizes recommended substitutes (P-001 -> P-002) without warning and enables allocation only once APPROVED', () => {
    const ord1001 = seed.orders.find((o) => o.id === 'ORD-1001')!;
    const oi1 = ord1001.items.find((i) => i.id === 'OI-1')!;
    const approvedSub: SubstitutionRequest = {
      id: 'SUB-TEST',
      orderId: 'ORD-1001',
      orderItemId: 'OI-1',
      requestedProductId: 'P-001',
      proposedProductId: 'P-002',
      requestedQty: 100,
      proposedQty: 100,
      status: 'APPROVED',
      proposedUnitPrice: 135
    };

    const evaluation = evaluateSubstitution(
      approvedSub,
      oi1,
      getProduct('P-001'),
      getProduct('P-002')
    );

    expect(evaluation.isRecommendedSubstitute).toBeTrue();
    expect(evaluation.warningMessage).toBeNull();
    expect(evaluation.unitPriceDelta).toBe(50);
    expect(evaluation.totalPriceImpact).toBe(5000);
    expect(evaluation.canDecideApproval).toBeFalse();
    expect(evaluation.canAllocateProposedProduct).toBeTrue();
  });

  it('enforces explicit substitution approval state machine transitions', () => {
    expect(canTransitionSubstitutionStatus('PENDING_CUSTOMER_APPROVAL', 'APPROVED')).toBeTrue();
    expect(canTransitionSubstitutionStatus('PENDING_CUSTOMER_APPROVAL', 'REJECTED')).toBeTrue();
    expect(canTransitionSubstitutionStatus('APPROVED', 'REJECTED')).toBeFalse();
    expect(canTransitionSubstitutionStatus('REJECTED', 'APPROVED')).toBeFalse();
  });

  it('fails closed on invalid substitution quantities or negative prices', () => {
    const ord1003 = seed.orders.find((o) => o.id === 'ORD-1003')!;
    const oi4 = ord1003.items.find((i) => i.id === 'OI-4')!;
    const invalidSub: SubstitutionRequest = {
      ...seed.substitutionRequests[0],
      proposedQty: -5,
      proposedUnitPrice: NaN
    };

    const evaluation = evaluateSubstitution(
      invalidSub,
      oi4,
      getProduct('P-008'),
      getProduct('P-007')
    );

    expect(evaluation.isValid).toBeFalse();
    expect(evaluation.validationErrors.length).toBe(2);
    expect(evaluation.canDecideApproval).toBeFalse();
    expect(evaluation.canAllocateProposedProduct).toBeFalse();
  });
});
