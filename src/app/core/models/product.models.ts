export type ProductCategory = 'VEGETABLES' | 'DAIRY' | 'FRUIT' | 'MEAT';

export type UnitOfMeasure = 'KG' | 'L' | 'PCS';

export interface Product {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly category: ProductCategory;
  readonly unit: UnitOfMeasure;
  readonly basePrice: number;
  readonly active: boolean;
  readonly substitutableWith: readonly string[];
}

export interface PricingAgreement {
  readonly id: string;
  readonly customerId: string;
  readonly productId: string;
  readonly unitPrice: number;
  readonly validFrom: string;
  readonly validTo: string;
  readonly priority: number;
  readonly allowPromotionStacking: boolean;
}

export interface Promotion {
  readonly id: string;
  readonly productId: string;
  readonly discountPercent: number;
  readonly validFrom: string;
  readonly validTo: string;
  readonly active: boolean;
}

export type PricingSource =
  | 'BASE_PRICE'
  | 'BASE_PLUS_PROMOTION'
  | 'AGREEMENT'
  | 'AGREEMENT_PLUS_PROMOTION';

export interface EffectivePriceBreakdown {
  readonly productId: string;
  readonly customerId: string;
  readonly referenceDate: string;
  readonly basePrice: number;
  readonly appliedAgreement: PricingAgreement | null;
  readonly appliedPromotion: Promotion | null;
  readonly promotionStackingPermitted: boolean;
  readonly promotionBlockedReason: string | null;
  readonly effectiveUnitPrice: number;
  readonly source: PricingSource;
  readonly isValid: boolean;
  readonly validationErrors: readonly string[];
}

export interface PriceSnapshotComparison {
  readonly orderItemId: string;
  readonly productId: string;
  readonly requestedQty: number;
  readonly unitPriceSnapshot: number;
  readonly snapshotLineTotal: number;
  readonly livePrice: EffectivePriceBreakdown;
  readonly liveLineTotal: number;
  readonly unitPriceDelta: number;
  readonly lineTotalDelta: number;
  readonly hasVariance: boolean;
  readonly isValid: boolean;
  readonly validationErrors: readonly string[];
}
