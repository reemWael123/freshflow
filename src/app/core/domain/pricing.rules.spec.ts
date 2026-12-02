import seedData from '../api/seed-data.json';
import { Customer, FreshFlowSeedDataset, PricingAgreement, Product } from '../models';
import {
  calculateEffectivePrice,
  calculateOrderLineSubtotal,
  calculateOrderLineSubtotalChecked,
  comparePriceSnapshot
} from './pricing.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;
const AS_OF = seed.meta.asOf;

function getCustomer(id: string): Customer {
  return seed.customers.find((c) => c.id === id)!;
}

function getProduct(id: string): Product {
  return seed.products.find((p) => p.id === id)!;
}

describe('pricing.rules', () => {
  it('applies customer pricing agreement without stacking promotion when stacking is disabled (CUST-001 + P-001)', () => {
    const result = calculateEffectivePrice(
      getProduct('P-001'),
      getCustomer('CUST-001'),
      seed.pricingAgreements,
      seed.promotions,
      AS_OF
    );

    expect(result.appliedAgreement?.id).toBe('AGR-001');
    expect(result.appliedPromotion).toBeNull();
    expect(result.promotionStackingPermitted).toBeFalse();
    expect(result.promotionBlockedReason).toContain('PROMO-001');
    expect(result.effectiveUnitPrice).toBe(85);
    expect(result.source).toBe('AGREEMENT');
  });

  it('stacks promotion on agreement when both customer and agreement permit stacking (CUST-002 + P-005)', () => {
    const result = calculateEffectivePrice(
      getProduct('P-005'),
      getCustomer('CUST-002'),
      seed.pricingAgreements,
      seed.promotions,
      AS_OF
    );

    expect(result.appliedAgreement?.id).toBe('AGR-003');
    expect(result.appliedPromotion?.id).toBe('PROMO-002');
    expect(result.promotionStackingPermitted).toBeTrue();
    expect(result.effectiveUnitPrice).toBe(35.15); // 37 * 0.95
    expect(result.source).toBe('AGREEMENT_PLUS_PROMOTION');
  });

  it('applies active promotion to base price when no customer agreement exists (CUST-003 + P-008)', () => {
    const result = calculateEffectivePrice(
      getProduct('P-008'),
      getCustomer('CUST-003'),
      seed.pricingAgreements,
      seed.promotions,
      AS_OF
    );

    expect(result.appliedAgreement).toBeNull();
    expect(result.appliedPromotion?.id).toBe('PROMO-003');
    expect(result.effectiveUnitPrice).toBe(108); // 120 * 0.90
    expect(result.source).toBe('BASE_PLUS_PROMOTION');
  });

  describe('Verification Scenario #5 — Price snapshot immutability', () => {
    it('never mutates stored order unitPriceSnapshot when live catalog basePrice or agreement changes', () => {
      const ord1001 = seed.orders.find((o) => o.id === 'ORD-1001')!;
      const itemOi1 = ord1001.items.find((i) => i.id === 'OI-1')!;
      const cust001 = getCustomer('CUST-001');

      const updatedAgreements: PricingAgreement[] = seed.pricingAgreements.map((agr) =>
        agr.id === 'AGR-001' ? { ...agr, unitPrice: 92 } : agr
      );

      const comparison = comparePriceSnapshot(
        itemOi1,
        getProduct('P-001'),
        cust001,
        updatedAgreements,
        seed.promotions,
        AS_OF
      );

      expect(itemOi1.unitPriceSnapshot).toBe(85);
      expect(comparison.unitPriceSnapshot).toBe(85);
      expect(comparison.snapshotLineTotal).toBe(8500);
      expect(comparison.livePrice.effectiveUnitPrice).toBe(92);
      expect(comparison.liveLineTotal).toBe(9200);
      expect(comparison.unitPriceDelta).toBe(7);
      expect(comparison.lineTotalDelta).toBe(700);
      expect(comparison.hasVariance).toBeTrue();
    });
  });

  it('computes order line subtotal independently of order.creditReservation', () => {
    const ord1001 = seed.orders.find((o) => o.id === 'ORD-1001')!;
    const subtotal = calculateOrderLineSubtotal(ord1001.items);

    expect(subtotal).toBe(10500); // 100*85 + 50*40
    expect(ord1001.creditReservation).toBe(20000);
    expect(subtotal).not.toBe(ord1001.creditReservation);
  });

  it('exposes explicit validation errors for invalid prices/quantities while permitting valid zero', () => {
    const cust001 = getCustomer('CUST-001');
    const zeroPriceProduct: Product = { ...getProduct('P-004'), basePrice: 0 };
    const zeroResult = calculateEffectivePrice(
      zeroPriceProduct,
      cust001,
      seed.pricingAgreements,
      seed.promotions,
      AS_OF
    );
    expect(zeroResult.isValid).toBeTrue();
    expect(zeroResult.effectiveUnitPrice).toBe(0);

    const invalidPriceProduct: Product = { ...getProduct('P-004'), basePrice: -10 };
    const invalidResult = calculateEffectivePrice(
      invalidPriceProduct,
      cust001,
      seed.pricingAgreements,
      seed.promotions,
      AS_OF
    );
    expect(invalidResult.isValid).toBeFalse();
    expect(invalidResult.validationErrors.length).toBeGreaterThan(0);

    const badSubtotal = calculateOrderLineSubtotalChecked([
      { id: 'OI-BAD', productId: 'P-001', requestedQty: NaN, unitPriceSnapshot: 85 }
    ]);
    expect(badSubtotal.valid).toBeFalse();
    expect(() =>
      calculateOrderLineSubtotal([
        { id: 'OI-BAD', productId: 'P-001', requestedQty: -5, unitPriceSnapshot: 85 }
      ])
    ).toThrowError(/Invalid order line pricing data/);
  });
});
