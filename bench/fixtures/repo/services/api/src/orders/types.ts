export type OrderStatus = 'draft' | 'placed' | 'paid' | 'shipped' | 'delivered' | 'cancelled' | 'refunded';

export interface Money {
  /** Minor units (cents). Never floats. */
  amount: number;
  currency: string;
}

export interface LineItem {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: Money;
  /** Tax category for the pricing engine, e.g. "standard", "reduced", "exempt". */
  taxCategory: string;
  weightGrams?: number;
}

export interface Address {
  name: string;
  line1: string;
  line2?: string;
  city: string;
  postalCode: string;
  country: string;
}

export interface Order {
  id: string;
  customerId: string;
  status: OrderStatus;
  items: LineItem[];
  shippingAddress: Address;
  couponCode?: string;
  totals?: OrderTotals;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface OrderTotals {
  subtotal: Money;
  discount: Money;
  tax: Money;
  shipping: Money;
  total: Money;
}

export interface OrderEvent {
  orderId: string;
  type: 'placed' | 'paid' | 'shipped' | 'cancelled' | 'refunded';
  at: string;
  data?: Record<string, unknown>;
}

/** Allowed status transitions. Anything else is a conflict. */
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ['placed', 'cancelled'],
  placed: ['paid', 'cancelled'],
  paid: ['shipped', 'refunded', 'cancelled'],
  shipped: ['delivered', 'refunded'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: []
};
