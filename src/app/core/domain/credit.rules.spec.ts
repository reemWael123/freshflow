import seedData from '../api/seed-data.json';
import { Customer, FreshFlowSeedDataset, Order } from '../models';
import { evaluateCustomerCreditExposure } from './credit.rules';

const seed = seedData as unknown as FreshFlowSeedDataset;

function getCustomer(id: string): Customer {
  return seed.customers.find((c) => c.id === id)!;
}

function getOrder(id: string): Order {
  return seed.orders.find((o) => o.id === id)!;
}

describe('credit.rules', () => {
  it('separates outstanding balance, current reservation, other open reservations, and counts each open order once (CUST-001 / ORD-1001)', () => {
    const cust001 = getCustomer('CUST-001');
    const cust001Orders = seed.orders.filter((o) => o.customerId === 'CUST-001');
    const ord1001 = getOrder('ORD-1001');

    const summary = evaluateCustomerCreditExposure(cust001, cust001Orders, ord1001);

    expect(summary.outstandingBalance).toBe(65000);
    expect(summary.currentOrderReservation).toBe(20000);
    // ORD-1009 (11785) + ORD-1017 (2313) = 14098; ORD-1001 NOT double-counted
    expect(summary.otherOpenReservations).toBe(14098);
    expect(summary.totalOpenReservations).toBe(34098);
    expect(summary.totalProjectedExposure).toBe(99098);
    expect(summary.remainingCredit).toBe(902);
    expect(summary.includedOpenOrderIds).toEqual(['ORD-1001', 'ORD-1009', 'ORD-1017']);
    expect(summary.isAccountOnHold).toBeFalse();
    expect(summary.isCreditLimitExceeded).toBeFalse();
    expect(summary.canAcceptCommercially).toBeTrue();
    expect(summary.warnings.map((w) => w.code)).toContain('HIGH_CREDIT_UTILIZATION');
    expect(summary.warnings.map((w) => w.code)).toContain('RESERVATION_SUBTOTAL_MISMATCH');
  });

  describe('Verification Scenario #6 — Distinct ACCOUNT_ON_HOLD, CREDIT_BLOCK, and ORDER_ON_HOLD', () => {
    it('flags both ACCOUNT_ON_HOLD and CREDIT_BLOCK (plus ORDER_ON_HOLD) distinctly for CUST-005 / ORD-1005', () => {
      const cust005 = getCustomer('CUST-005');
      const cust005Orders = seed.orders.filter((o) => o.customerId === 'CUST-005');
      const ord1005 = getOrder('ORD-1005');

      const summary = evaluateCustomerCreditExposure(cust005, cust005Orders, ord1005);

      expect(summary.outstandingBalance).toBe(31500);
      expect(summary.currentOrderReservation).toBe(900);
      // Includes ON_HOLD order ORD-1013 (3705) per documented open-reservation policy
      expect(summary.otherOpenReservations).toBe(3705);
      expect(summary.totalProjectedExposure).toBe(36105);
      expect(summary.remainingCredit).toBe(-6105);
      expect(summary.isAccountOnHold).toBeTrue();
      expect(summary.isCreditLimitExceeded).toBeTrue();
      expect(summary.isOrderOnHold).toBeTrue();
      expect(summary.canAcceptCommercially).toBeFalse();
      expect(summary.blockers.map((b) => b.code)).toEqual([
        'ACCOUNT_ON_HOLD',
        'CREDIT_BLOCK',
        'ORDER_ON_HOLD'
      ]);
    });

    it('distinguishes pure CREDIT_BLOCK on an ACTIVE customer from ACCOUNT_ON_HOLD', () => {
      const activeTightCustomer: Customer = {
        ...getCustomer('CUST-001'),
        status: 'ACTIVE',
        creditLimit: 90000
      };
      const orders = seed.orders.filter((o) => o.customerId === 'CUST-001');
      const summary = evaluateCustomerCreditExposure(
        activeTightCustomer,
        orders,
        getOrder('ORD-1001')
      );

      expect(summary.isAccountOnHold).toBeFalse();
      expect(summary.isCreditLimitExceeded).toBeTrue();
      expect(summary.canAcceptCommercially).toBeFalse();
      expect(summary.blockers.map((b) => b.code)).toEqual(['CREDIT_BLOCK']);
    });

    it('distinguishes pure ACCOUNT_ON_HOLD on a customer within credit limit from CREDIT_BLOCK', () => {
      const heldWithinLimit: Customer = {
        ...getCustomer('CUST-003'),
        status: 'ON_HOLD'
      };
      const orders = seed.orders.filter((o) => o.customerId === 'CUST-003');
      const summary = evaluateCustomerCreditExposure(
        heldWithinLimit,
        orders,
        getOrder('ORD-1003')
      );

      expect(summary.isAccountOnHold).toBeTrue();
      expect(summary.isCreditLimitExceeded).toBeFalse();
      expect(summary.canAcceptCommercially).toBeFalse();
      expect(summary.blockers.map((b) => b.code)).toEqual(['ACCOUNT_ON_HOLD']);
    });

    it('distinguishes order-level ORDER_ON_HOLD on an ACTIVE customer within credit limit and blocks commercial processing (ORD-1019 / CUST-003)', () => {
      const cust003 = getCustomer('CUST-003');
      const orders = seed.orders.filter((o) => o.customerId === 'CUST-003');
      const summary = evaluateCustomerCreditExposure(cust003, orders, getOrder('ORD-1019'));

      expect(summary.isAccountOnHold).toBeFalse();
      expect(summary.isCreditLimitExceeded).toBeFalse();
      expect(summary.isOrderOnHold).toBeTrue();
      expect(summary.canAcceptCommercially).toBeFalse();
      expect(summary.blockers.map((b) => b.code)).toEqual(['ORDER_ON_HOLD']);
    });
  });

  it('includes PARTIALLY_FULFILLED reservations and excludes FULFILLED orders from projected exposure', () => {
    const cust006 = getCustomer('CUST-006');
    const orders: Order[] = [
      getOrder('ORD-1006'), // PARTIALLY_FULFILLED, 9750
      { ...getOrder('ORD-1014'), status: 'FULFILLED' } // excluded
    ];

    const summary = evaluateCustomerCreditExposure(cust006, orders);

    expect(summary.totalOpenReservations).toBe(9750);
    expect(summary.totalProjectedExposure).toBe(89750);
    expect(summary.includedOpenOrderIds).toEqual(['ORD-1006']);
  });

  it('fails closed with DATA_INTEGRITY_ERROR when credit limit, balance, or order reservation is non-finite or negative', () => {
    const badCustomer: Customer = {
      ...getCustomer('CUST-003'),
      creditLimit: NaN
    };
    const badOrder: Order = {
      ...getOrder('ORD-1003'),
      creditReservation: -100
    };

    const summary = evaluateCustomerCreditExposure(badCustomer, [badOrder], badOrder);

    expect(summary.hasIntegrityIssues).toBeTrue();
    expect(summary.canAcceptCommercially).toBeFalse();
    expect(summary.blockers.map((b) => b.code)).toContain('DATA_INTEGRITY_ERROR');
  });
});
