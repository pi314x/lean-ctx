import type { LineItem, Money, OrderTotals } from './types.js';

/** Tax rates per country and category, as fractions. */
export const TAX_RATES: Record<string, Record<string, number>> = {
  DE: { standard: 0.19, reduced: 0.07, exempt: 0 },
  FR: { standard: 0.2, reduced: 0.055, exempt: 0 },
  NL: { standard: 0.21, reduced: 0.09, exempt: 0 },
  US: { standard: 0, reduced: 0, exempt: 0 }
};

export interface Coupon {
  code: string;
  kind: 'percent' | 'fixed' | 'free_shipping';
  /** Percent as 0..100, or a fixed amount in minor units. */
  value: number;
  minSubtotal?: number;
  expiresAt?: string;
  /** Only these SKUs are discounted; empty means all. */
  skus?: string[];
}

export interface ShippingRule {
  country: string;
  baseFee: number;
  perKgFee: number;
  freeAbove?: number;
}

export class PricingError extends Error {
  constructor(
    readonly code: 'currency_mismatch' | 'coupon_expired' | 'coupon_min_subtotal' | 'unknown_country',
    message: string
  ) {
    super(message);
  }
}

const money = (amount: number, currency: string): Money => ({ amount: Math.round(amount), currency });

/** Rounds half to even ("banker's rounding") to avoid a systematic upward bias on tax. */
export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (Math.abs(diff - 0.5) < 1e-9) return floor % 2 === 0 ? floor : floor + 1;
  return Math.round(value);
}

export function subtotalOf(items: LineItem[]): Money {
  if (items.length === 0) return money(0, 'EUR');
  const currency = (items[0] as LineItem).unitPrice.currency;
  let amount = 0;
  for (const item of items) {
    if (item.unitPrice.currency !== currency) throw new PricingError('currency_mismatch', `mixed currencies: ${currency} and ${item.unitPrice.currency}`);
    amount += item.unitPrice.amount * item.quantity;
  }
  return money(amount, currency);
}

/**
 * Applies a coupon to the eligible items and returns the discount in minor units.
 * A fixed discount never exceeds the eligible subtotal; percent coupons round half to even.
 */
export function applyCoupon(items: LineItem[], coupon: Coupon, now: Date = new Date()): number {
  if (coupon.expiresAt !== undefined && new Date(coupon.expiresAt) < now) {
    throw new PricingError('coupon_expired', `coupon ${coupon.code} expired`);
  }
  const eligible = coupon.skus !== undefined && coupon.skus.length > 0 ? items.filter((item) => coupon.skus?.includes(item.sku)) : items;
  const eligibleSubtotal = eligible.reduce((sum, item) => sum + item.unitPrice.amount * item.quantity, 0);
  if (coupon.minSubtotal !== undefined && subtotalOf(items).amount < coupon.minSubtotal) {
    throw new PricingError('coupon_min_subtotal', `coupon ${coupon.code} needs a subtotal of ${coupon.minSubtotal}`);
  }
  switch (coupon.kind) {
    case 'percent':
      return roundHalfEven((eligibleSubtotal * Math.min(100, Math.max(0, coupon.value))) / 100);
    case 'fixed':
      return Math.min(eligibleSubtotal, coupon.value);
    case 'free_shipping':
      return 0;
  }
}

/** Tax per line, after spreading the discount proportionally over the lines. */
export function computeTax(items: LineItem[], discount: number, country: string): number {
  const rates = TAX_RATES[country];
  if (rates === undefined) throw new PricingError('unknown_country', `no tax table for ${country}`);
  const subtotal = items.reduce((sum, item) => sum + item.unitPrice.amount * item.quantity, 0);
  if (subtotal === 0) return 0;
  let tax = 0;
  for (const item of items) {
    const line = item.unitPrice.amount * item.quantity;
    const share = line - (discount * line) / subtotal;
    tax += share * (rates[item.taxCategory] ?? rates.standard ?? 0);
  }
  return roundHalfEven(tax);
}

export function shippingFee(items: LineItem[], rule: ShippingRule, subtotal: number, freeShipping: boolean): number {
  if (freeShipping || (rule.freeAbove !== undefined && subtotal >= rule.freeAbove)) return 0;
  const grams = items.reduce((sum, item) => sum + (item.weightGrams ?? 0) * item.quantity, 0);
  return rule.baseFee + Math.ceil(grams / 1000) * rule.perKgFee;
}

/** Full price calculation for an order: subtotal, discount, tax, shipping and total. */
export function priceOrder(items: LineItem[], country: string, rule: ShippingRule, coupon?: Coupon, now: Date = new Date()): OrderTotals {
  const subtotal = subtotalOf(items);
  const discount = coupon !== undefined ? applyCoupon(items, coupon, now) : 0;
  const tax = computeTax(items, discount, country);
  const shipping = shippingFee(items, rule, subtotal.amount - discount, coupon?.kind === 'free_shipping');
  const currency = subtotal.currency;
  return {
    subtotal,
    discount: money(discount, currency),
    tax: money(tax, currency),
    shipping: money(shipping, currency),
    total: money(subtotal.amount - discount + tax + shipping, currency)
  };
}
