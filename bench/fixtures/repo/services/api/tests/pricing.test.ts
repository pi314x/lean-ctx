import { describe, expect, it } from 'vitest';
import { applyCoupon, computeTax, priceOrder, roundHalfEven, subtotalOf, PricingError } from '../src/orders/pricing.js';
import type { LineItem } from '../src/orders/types.js';

const item = (sku: string, amount: number, quantity = 1, taxCategory = 'standard'): LineItem => ({
  sku,
  name: sku,
  quantity,
  unitPrice: { amount, currency: 'EUR' },
  taxCategory,
  weightGrams: 500
});

describe('roundHalfEven', () => {
  it('rounds halves to the even neighbour', () => {
    expect(roundHalfEven(2.5)).toBe(2);
    expect(roundHalfEven(3.5)).toBe(4);
    expect(roundHalfEven(2.4)).toBe(2);
  });
});

describe('subtotalOf', () => {
  it('sums quantity times unit price', () => {
    expect(subtotalOf([item('a', 1000, 2), item('b', 250)]).amount).toBe(2250);
  });

  it('rejects mixed currencies', () => {
    const usd: LineItem = { ...item('c', 100), unitPrice: { amount: 100, currency: 'USD' } };
    expect(() => subtotalOf([item('a', 100), usd])).toThrow(PricingError);
  });
});

describe('applyCoupon', () => {
  it('applies a percent coupon to eligible skus only', () => {
    const discount = applyCoupon([item('a', 1000), item('b', 1000)], { code: 'TEN', kind: 'percent', value: 10, skus: ['a'] });
    expect(discount).toBe(100);
  });

  it('caps a fixed coupon at the subtotal', () => {
    expect(applyCoupon([item('a', 500)], { code: 'BIG', kind: 'fixed', value: 2000 })).toBe(500);
  });

  it('refuses an expired coupon', () => {
    expect(() => applyCoupon([item('a', 500)], { code: 'OLD', kind: 'fixed', value: 100, expiresAt: '2020-01-01' }, new Date('2024-01-01'))).toThrow(/expired/);
  });
});

describe('computeTax', () => {
  it('uses the reduced rate per category', () => {
    expect(computeTax([item('book', 1000, 1, 'reduced')], 0, 'DE')).toBe(70);
  });

  it('spreads the discount over lines before tax', () => {
    expect(computeTax([item('a', 1000), item('b', 1000)], 200, 'DE')).toBe(342);
  });
});

describe('priceOrder', () => {
  it('adds shipping unless above the free threshold', () => {
    const totals = priceOrder([item('a', 1000, 3)], 'DE', { country: 'DE', baseFee: 490, perKgFee: 100, freeAbove: 5000 });
    expect(totals.shipping.amount).toBe(490 + 2 * 100);
    expect(totals.total.amount).toBe(3000 + 570 + 690);
  });
});
