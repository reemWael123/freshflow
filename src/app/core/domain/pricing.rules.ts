import {
  Customer,
  EffectivePriceBreakdown,
  OrderItem,
  PriceSnapshotComparison,
  PricingAgreement,
  PricingSource,
  Product,
  Promotion
} from '../models';
import { extractIsoDate, isDateInRange } from './date.utils';
import { validateNonNegativeQuantity } from './quantity.utils';

export function roundCurrency(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export interface OrderSubtotalValidationResult {
  readonly valid: boolean;
  readonly subtotal: number;
  readonly errors: readonly string[];
}

/**
 * Selects the highest-priority active customer-specific pricing agreement
 * for the given product on `referenceDate`.
 */
export function findApplicableAgreement(
  customerId: string,
  productId: string,
  agreements: readonly PricingAgreement[],
  referenceDate: string
): PricingAgreement | null {
  const normalizedDate = extractIsoDate(referenceDate);
  const matching = agreements.filter(
    (agr) =>
      agr.customerId === customerId &&
      agr.productId === productId &&
      isDateInRange(normalizedDate, agr.validFrom, agr.validTo)
  );

  if (matching.length === 0) {
    return null;
  }

  return matching.slice().sort((a, b) => {
    if (b.priority !== a.priority) {
      return b.priority - a.priority;
    }
    if (a.unitPrice !== b.unitPrice) {
      return a.unitPrice - b.unitPrice;
    }
    return a.id.localeCompare(b.id);
  })[0];
}

/**
 * Selects the best active promotion for the given product on `referenceDate`.
 */
export function findApplicablePromotion(
  productId: string,
  promotions: readonly Promotion[],
  referenceDate: string
): Promotion | null {
  const normalizedDate = extractIsoDate(referenceDate);
  const matching = promotions.filter(
    (promo) =>
      promo.active &&
      promo.productId === productId &&
      isDateInRange(normalizedDate, promo.validFrom, promo.validTo)
  );

  if (matching.length === 0) {
    return null;
  }

  return matching.slice().sort((a, b) => {
    if (b.discountPercent !== a.discountPercent) {
      return b.discountPercent - a.discountPercent;
    }
    return a.id.localeCompare(b.id);
  })[0];
}

/**
 * Calculates the live effective unit price for a customer and product as of `referenceDate`:
 * 1. Starts from `product.basePrice`.
 * 2. Applies active customer-specific `PricingAgreement` if present.
 * 3. Applies active `Promotion` if no agreement applies, OR if BOTH
 *    `customer.allowContractPromotionStacking` and `agreement.allowPromotionStacking` are true.
 * Validates numeric pricing inputs explicitly without silently coercing invalid values to zero.
 */
export function calculateEffectivePrice(
  product: Product,
  customer: Customer,
  agreements: readonly PricingAgreement[],
  promotions: readonly Promotion[],
  referenceDate: string
): EffectivePriceBreakdown {
  const normalizedDate = extractIsoDate(referenceDate);
  const validationErrors: string[] = [];

  const basePriceCheck = validateNonNegativeQuantity(
    product.basePrice,
    `Base price for product ${product.id}`
  );
  if (!basePriceCheck.valid) {
    validationErrors.push(basePriceCheck.reason);
  }

  const agreement = findApplicableAgreement(
    customer.id,
    product.id,
    agreements,
    normalizedDate
  );
  const activePromotion = findApplicablePromotion(product.id, promotions, normalizedDate);

  if (agreement) {
    const agreementPriceCheck = validateNonNegativeQuantity(
      agreement.unitPrice,
      `Agreement ${agreement.id} unit price`
    );
    if (!agreementPriceCheck.valid) {
      validationErrors.push(agreementPriceCheck.reason);
    }
  }

  if (activePromotion) {
    const promoCheck = validateNonNegativeQuantity(
      activePromotion.discountPercent,
      `Promotion ${activePromotion.id} discount percent`
    );
    if (!promoCheck.valid) {
      validationErrors.push(promoCheck.reason);
    } else if (promoCheck.value > 100) {
      validationErrors.push(
        `Promotion ${activePromotion.id} discount percent cannot exceed 100% (received ${promoCheck.value}%).`
      );
    }
  }

  if (validationErrors.length > 0) {
    return {
      productId: product.id,
      customerId: customer.id,
      referenceDate: normalizedDate,
      basePrice: basePriceCheck.valid ? basePriceCheck.value : 0,
      appliedAgreement: agreement,
      appliedPromotion: null,
      promotionStackingPermitted: false,
      promotionBlockedReason: null,
      effectiveUnitPrice: 0,
      source: agreement ? 'AGREEMENT' : 'BASE_PRICE',
      isValid: false,
      validationErrors
    };
  }

  let effectiveUnitPrice = product.basePrice;
  let appliedPromotion: Promotion | null = null;
  let promotionStackingPermitted = false;
  let promotionBlockedReason: string | null = null;
  let source: PricingSource = 'BASE_PRICE';

  if (agreement) {
    effectiveUnitPrice = agreement.unitPrice;
    source = 'AGREEMENT';

    if (activePromotion) {
      promotionStackingPermitted =
        customer.allowContractPromotionStacking && agreement.allowPromotionStacking;

      if (promotionStackingPermitted) {
        effectiveUnitPrice = roundCurrency(
          agreement.unitPrice * (1 - activePromotion.discountPercent / 100)
        );
        appliedPromotion = activePromotion;
        source = 'AGREEMENT_PLUS_PROMOTION';
      } else if (!customer.allowContractPromotionStacking && !agreement.allowPromotionStacking) {
        promotionBlockedReason = `Promotion ${activePromotion.id} (${activePromotion.discountPercent}% off) not applied: neither customer nor agreement ${agreement.id} allows contract-promotion stacking.`;
      } else if (!customer.allowContractPromotionStacking) {
        promotionBlockedReason = `Promotion ${activePromotion.id} (${activePromotion.discountPercent}% off) not applied: customer account does not allow contract-promotion stacking.`;
      } else {
        promotionBlockedReason = `Promotion ${activePromotion.id} (${activePromotion.discountPercent}% off) not applied: agreement ${agreement.id} does not allow promotion stacking.`;
      }
    }
  } else if (activePromotion) {
    effectiveUnitPrice = roundCurrency(
      product.basePrice * (1 - activePromotion.discountPercent / 100)
    );
    appliedPromotion = activePromotion;
    promotionStackingPermitted = true;
    source = 'BASE_PLUS_PROMOTION';
  }

  return {
    productId: product.id,
    customerId: customer.id,
    referenceDate: normalizedDate,
    basePrice: product.basePrice,
    appliedAgreement: agreement,
    appliedPromotion,
    promotionStackingPermitted,
    promotionBlockedReason,
    effectiveUnitPrice,
    source,
    isValid: true,
    validationErrors: []
  };
}

/**
 * Compares an order item's immutable `unitPriceSnapshot` against the current live
 * calculated price without ever mutating the stored order snapshot.
 */
export function comparePriceSnapshot(
  item: OrderItem,
  product: Product,
  customer: Customer,
  agreements: readonly PricingAgreement[],
  promotions: readonly Promotion[],
  referenceDate: string
): PriceSnapshotComparison {
  const livePrice = calculateEffectivePrice(
    product,
    customer,
    agreements,
    promotions,
    referenceDate
  );

  const validationErrors: string[] = [...livePrice.validationErrors];

  const qtyCheck = validateNonNegativeQuantity(
    item.requestedQty,
    `Requested quantity for order item ${item.id}`
  );
  if (!qtyCheck.valid) {
    validationErrors.push(qtyCheck.reason);
  }

  const snapshotCheck = validateNonNegativeQuantity(
    item.unitPriceSnapshot,
    `Unit price snapshot for order item ${item.id}`
  );
  if (!snapshotCheck.valid) {
    validationErrors.push(snapshotCheck.reason);
  }

  if (validationErrors.length > 0) {
    return {
      orderItemId: item.id,
      productId: item.productId,
      requestedQty: qtyCheck.valid ? qtyCheck.value : 0,
      unitPriceSnapshot: snapshotCheck.valid ? snapshotCheck.value : 0,
      snapshotLineTotal: 0,
      livePrice,
      liveLineTotal: 0,
      unitPriceDelta: 0,
      lineTotalDelta: 0,
      hasVariance: false,
      isValid: false,
      validationErrors
    };
  }

  const snapshotLineTotal = roundCurrency(item.requestedQty * item.unitPriceSnapshot);
  const liveLineTotal = roundCurrency(item.requestedQty * livePrice.effectiveUnitPrice);
  const unitPriceDelta = roundCurrency(livePrice.effectiveUnitPrice - item.unitPriceSnapshot);
  const lineTotalDelta = roundCurrency(liveLineTotal - snapshotLineTotal);

  return {
    orderItemId: item.id,
    productId: item.productId,
    requestedQty: item.requestedQty,
    unitPriceSnapshot: item.unitPriceSnapshot,
    snapshotLineTotal,
    livePrice,
    liveLineTotal,
    unitPriceDelta,
    lineTotalDelta,
    hasVariance: Math.abs(unitPriceDelta) > 0.001,
    isValid: true,
    validationErrors: []
  };
}

/**
 * Validated subtotal calculation returning explicit data-integrity errors instead
 * of propagating NaN or silently treating invalid line values as zero.
 */
export function calculateOrderLineSubtotalChecked(
  items: readonly OrderItem[]
): OrderSubtotalValidationResult {
  const errors: string[] = [];
  let subtotal = 0;

  for (const item of items) {
    const qtyCheck = validateNonNegativeQuantity(
      item.requestedQty,
      `Requested quantity for line ${item.id}`
    );
    const priceCheck = validateNonNegativeQuantity(
      item.unitPriceSnapshot,
      `Unit price snapshot for line ${item.id}`
    );

    if (!qtyCheck.valid) {
      errors.push(qtyCheck.reason);
    }
    if (!priceCheck.valid) {
      errors.push(priceCheck.reason);
    }
    if (qtyCheck.valid && priceCheck.valid) {
      subtotal += qtyCheck.value * priceCheck.value;
    }
  }

  if (errors.length > 0 || !Number.isFinite(subtotal)) {
    return {
      valid: false,
      subtotal: 0,
      errors:
        errors.length > 0
          ? errors
          : ['Calculated order line subtotal is not finite.']
    };
  }

  return {
    valid: true,
    subtotal: roundCurrency(subtotal),
    errors: []
  };
}

/**
 * Calculates the order's line-item subtotal from immutable `requestedQty` and `unitPriceSnapshot`.
 * Explicitly kept separate from `order.creditReservation`.
 * Throws if any order line has missing, non-finite, or negative quantity/price.
 */
export function calculateOrderLineSubtotal(items: readonly OrderItem[]): number {
  const checked = calculateOrderLineSubtotalChecked(items);
  if (!checked.valid) {
    throw new Error(`Invalid order line pricing data: ${checked.errors.join(' ')}`);
  }
  return checked.subtotal;
}
