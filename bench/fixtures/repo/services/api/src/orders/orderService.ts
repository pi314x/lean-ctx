import { randomUUID } from 'node:crypto';
import type { Pool } from '../db/pool.js';
import { HttpError } from '../http/router.js';
import { logger } from '../util/logger.js';
import { withRetry, isTransient } from '../util/retry.js';
import { priceOrder, type Coupon, type ShippingRule } from './pricing.js';
import { TRANSITIONS, type LineItem, type Order, type OrderEvent, type OrderStatus, type Address } from './types.js';

export interface PaymentGateway {
  charge(orderId: string, amount: number, currency: string, idempotencyKey: string): Promise<{ chargeId: string }>;
  refund(chargeId: string, amount: number, idempotencyKey: string): Promise<{ refundId: string }>;
}

export interface EventBus {
  publish(event: OrderEvent): Promise<void>;
}

export interface CouponLookup {
  find(code: string): Promise<Coupon | undefined>;
}

export interface OrderServiceDeps {
  db: Pool;
  payments: PaymentGateway;
  events: EventBus;
  coupons: CouponLookup;
  shippingRules: Record<string, ShippingRule>;
  now?: () => Date;
}

const MAX_ITEMS = 100;
const MAX_QUANTITY = 999;

export class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

/**
 * Order lifecycle: create, place, pay, ship, cancel, refund. Every state change goes through
 * `transition`, which enforces TRANSITIONS and optimistic locking on `version`.
 */
export class OrderService {
  private readonly now: () => Date;
  private readonly charges = new Map<string, string>();

  constructor(private readonly deps: OrderServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async create(customerId: string, items: LineItem[], shippingAddress: Address, couponCode?: string): Promise<Order> {
    this.validateItems(items);
    const order: Order = {
      id: randomUUID(),
      customerId,
      status: 'draft',
      items,
      shippingAddress,
      ...(couponCode !== undefined && { couponCode }),
      createdAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
      version: 1
    };
    order.totals = await this.price(order);
    await this.deps.db.query('INSERT INTO orders (id, customer_id, status, body, version) VALUES ($1, $2, $3, $4, $5)', [
      order.id,
      customerId,
      order.status,
      JSON.stringify(order),
      order.version
    ]);
    return order;
  }

  async get(orderId: string): Promise<Order> {
    const rows = await this.deps.db.query<{ body: string }>('SELECT body FROM orders WHERE id = $1', [orderId]);
    const row = rows[0];
    if (row === undefined) throw new HttpError(404, `order ${orderId} not found`);
    return JSON.parse(row.body) as Order;
  }

  /** Moves a draft to placed after re-pricing it, so a stale price is never charged. */
  async place(orderId: string): Promise<Order> {
    const order = await this.get(orderId);
    order.totals = await this.price(order);
    return this.transition(order, 'placed');
  }

  /**
   * Charges the order total with an idempotency key derived from the order id and version,
   * retrying transient gateway failures with exponential backoff.
   */
  async pay(orderId: string): Promise<Order> {
    const order = await this.get(orderId);
    if (order.status !== 'placed') throw new ConflictError(`cannot pay an order in status ${order.status}`);
    const total = order.totals?.total;
    if (total === undefined) throw new ConflictError('order has no totals');
    const key = `pay-${order.id}-${order.version}`;
    const { chargeId } = await withRetry(() => this.deps.payments.charge(order.id, total.amount, total.currency, key), {
      attempts: 4,
      retryOn: isTransient
    });
    this.charges.set(order.id, chargeId);
    return this.transition(order, 'paid', { chargeId });
  }

  async ship(orderId: string, trackingNumber: string): Promise<Order> {
    const order = await this.get(orderId);
    return this.transition(order, 'shipped', { trackingNumber });
  }

  /** Cancels an order. A paid order is refunded in full first. */
  async cancel(orderId: string, reason: string): Promise<Order> {
    const order = await this.get(orderId);
    if (order.status === 'paid') {
      await this.refundAmount(order, order.totals?.total.amount ?? 0);
    }
    return this.transition(order, 'cancelled', { reason });
  }

  /** Refunds all or part of a paid, shipped or delivered order. Partial refunds keep the status. */
  async refund(orderId: string, amount?: number): Promise<Order> {
    const order = await this.get(orderId);
    const total = order.totals?.total.amount ?? 0;
    const refundAmount = amount ?? total;
    if (refundAmount <= 0 || refundAmount > total) throw new HttpError(400, `refund amount must be between 1 and ${total}`);
    await this.refundAmount(order, refundAmount);
    if (refundAmount === total) return this.transition(order, 'refunded', { amount: refundAmount });
    logger.info('partial refund', { orderId, amount: refundAmount });
    return order;
  }

  private async refundAmount(order: Order, amount: number): Promise<void> {
    const chargeId = this.charges.get(order.id);
    if (chargeId === undefined) throw new ConflictError('no charge to refund');
    await withRetry(() => this.deps.payments.refund(chargeId, amount, `refund-${order.id}-${order.version}-${amount}`), { attempts: 4, retryOn: isTransient });
  }

  /** Applies a status change with optimistic locking; publishes the matching event after commit. */
  private async transition(order: Order, to: OrderStatus, data?: Record<string, unknown>): Promise<Order> {
    if (!TRANSITIONS[order.status].includes(to)) {
      throw new ConflictError(`cannot move order ${order.id} from ${order.status} to ${to}`);
    }
    const next: Order = { ...order, status: to, version: order.version + 1, updatedAt: this.now().toISOString() };
    const result = await this.deps.db.query<{ id: string }>('UPDATE orders SET status = $1, body = $2, version = $3 WHERE id = $4 AND version = $5 RETURNING id', [
      to,
      JSON.stringify(next),
      next.version,
      order.id,
      order.version
    ]);
    if (result.length === 0) throw new ConflictError(`order ${order.id} was modified concurrently`);
    if (to !== 'placed' || data !== undefined) {
      await this.deps.events.publish({ orderId: order.id, type: to as OrderEvent['type'], at: next.updatedAt, ...(data !== undefined && { data }) });
    }
    return next;
  }

  private async price(order: Order): Promise<Order['totals']> {
    const rule = this.deps.shippingRules[order.shippingAddress.country];
    if (rule === undefined) throw new HttpError(422, `we do not ship to ${order.shippingAddress.country}`);
    const coupon = order.couponCode !== undefined ? await this.deps.coupons.find(order.couponCode) : undefined;
    return priceOrder(order.items, order.shippingAddress.country, rule, coupon, this.now());
  }

  private validateItems(items: LineItem[]): void {
    if (items.length === 0) throw new HttpError(400, 'an order needs at least one item');
    if (items.length > MAX_ITEMS) throw new HttpError(400, `at most ${MAX_ITEMS} items per order`);
    for (const item of items) {
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_QUANTITY) {
        throw new HttpError(400, `invalid quantity for ${item.sku}`);
      }
      if (!Number.isInteger(item.unitPrice.amount) || item.unitPrice.amount < 0) throw new HttpError(400, `invalid price for ${item.sku}`);
    }
  }
}
