export type CustomerType =
  | 'RESTAURANT_GROUP'
  | 'HOTEL'
  | 'RESTAURANT'
  | 'RETAIL_CHAIN'
  | 'CAFE';

export type CustomerStatus = 'ACTIVE' | 'ON_HOLD';

export interface Customer {
  readonly id: string;
  readonly name: string;
  readonly type: CustomerType;
  readonly status: CustomerStatus;
  readonly creditLimit: number;
  readonly outstandingBalance: number;
  readonly paymentTermsDays: number;
  readonly minimumRemainingShelfLifeDays: number;
  readonly allowContractPromotionStacking: boolean;
}

export type CreditBlockerCode =
  | 'ACCOUNT_ON_HOLD'
  | 'CREDIT_BLOCK'
  | 'ORDER_ON_HOLD'
  | 'DATA_INTEGRITY_ERROR';

export type CreditWarningCode =
  | 'HIGH_CREDIT_UTILIZATION'
  | 'RESERVATION_SUBTOTAL_MISMATCH';

export interface CreditIssue {
  readonly code: CreditBlockerCode | CreditWarningCode;
  readonly severity: 'BLOCKER' | 'WARNING';
  readonly message: string;
}

export interface CreditExposureSummary {
  readonly customerId: string;
  readonly customerStatus: CustomerStatus;
  readonly creditLimit: number;
  readonly outstandingBalance: number;
  readonly currentOrderReservation: number;
  readonly otherOpenReservations: number;
  readonly totalOpenReservations: number;
  readonly totalProjectedExposure: number;
  readonly remainingCredit: number;
  readonly utilizationPercent: number;
  readonly isAccountOnHold: boolean;
  readonly isCreditLimitExceeded: boolean;
  readonly isOrderOnHold: boolean;
  readonly hasIntegrityIssues: boolean;
  readonly canAcceptCommercially: boolean;
  readonly blockers: readonly CreditIssue[];
  readonly warnings: readonly CreditIssue[];
  readonly includedOpenOrderIds: readonly string[];
}
