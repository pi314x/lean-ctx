package com.shipyard.inventory;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.locks.ReentrantLock;
import java.util.logging.Logger;

/**
 * Stock levels and reservations per warehouse. A reservation holds stock for a checkout
 * and expires unless it is committed.
 */
public class InventoryService {
    private static final Logger LOG = Logger.getLogger(InventoryService.class.getName());
    private static final Duration DEFAULT_HOLD = Duration.ofMinutes(15);

    private final Map<String, StockLevel> levels = new HashMap<>();
    private final ReservationRepository reservations;
    private final Clock clock;
    private final ReentrantLock lock = new ReentrantLock();

    public InventoryService(ReservationRepository reservations, Clock clock) {
        this.reservations = reservations;
        this.clock = clock;
    }

    private static String key(String warehouse, String sku) {
        return warehouse + "/" + sku;
    }

    /** Sets the on-hand quantity after a stock count. */
    public void recordCount(String warehouse, String sku, int onHand) {
        if (onHand < 0) {
            throw new IllegalArgumentException("on-hand quantity cannot be negative: " + onHand);
        }
        lock.lock();
        try {
            levels.computeIfAbsent(key(warehouse, sku), k -> new StockLevel(warehouse, sku)).setOnHand(onHand);
        } finally {
            lock.unlock();
        }
    }

    /** Available = on hand minus active reservations. */
    public int available(String warehouse, String sku) {
        StockLevel level = levels.get(key(warehouse, sku));
        if (level == null) {
            return 0;
        }
        return level.getOnHand() - reservations.activeQuantity(warehouse, sku, clock.instant());
    }

    /**
     * Reserves stock for a checkout. Fails with InsufficientStockException when not enough is available;
     * never reserves partially.
     */
    public Reservation reserve(String orderId, String warehouse, String sku, int quantity) {
        if (quantity <= 0) {
            throw new IllegalArgumentException("quantity must be positive");
        }
        lock.lock();
        try {
            int free = available(warehouse, sku);
            if (free < quantity) {
                throw new InsufficientStockException(sku, quantity, free);
            }
            Instant expiresAt = clock.instant().plus(DEFAULT_HOLD);
            Reservation reservation = new Reservation(orderId, warehouse, sku, quantity, expiresAt);
            reservations.save(reservation);
            LOG.fine(() -> "reserved " + quantity + " of " + sku + " for " + orderId);
            return reservation;
        } finally {
            lock.unlock();
        }
    }

    /** Turns a reservation into a permanent stock decrement when the order ships. */
    public void commit(String orderId) {
        lock.lock();
        try {
            for (Reservation reservation : reservations.findByOrder(orderId)) {
                StockLevel level = levels.get(key(reservation.warehouse(), reservation.sku()));
                if (level == null) {
                    throw new IllegalStateException("no stock level for " + reservation.sku());
                }
                level.setOnHand(level.getOnHand() - reservation.quantity());
                reservations.delete(reservation);
            }
        } finally {
            lock.unlock();
        }
    }

    /** Releases every reservation of an order, e.g. after a cancelled checkout. */
    public int release(String orderId) {
        List<Reservation> held = reservations.findByOrder(orderId);
        held.forEach(reservations::delete);
        return held.size();
    }

    /** Deletes expired reservations; returns how many were removed. */
    public int expireReservations() {
        Instant now = clock.instant();
        List<Reservation> expired = new ArrayList<>();
        for (Reservation reservation : reservations.findAll()) {
            if (!reservation.expiresAt().isAfter(now)) {
                expired.add(reservation);
            }
        }
        expired.forEach(reservations::delete);
        return expired.size();
    }

    /** SKUs whose available quantity dropped below their reorder point. */
    public List<String> belowReorderPoint() {
        List<String> skus = new ArrayList<>();
        for (StockLevel level : levels.values()) {
            if (available(level.getWarehouse(), level.getSku()) < level.getReorderPoint()) {
                skus.add(level.getSku());
            }
        }
        return skus;
    }

    public Optional<StockLevel> level(String warehouse, String sku) {
        return Optional.ofNullable(levels.get(key(warehouse, sku)));
    }

    public record Reservation(String orderId, String warehouse, String sku, int quantity, Instant expiresAt) {}

    public static class InsufficientStockException extends RuntimeException {
        public InsufficientStockException(String sku, int requested, int available) {
            super("insufficient stock for " + sku + ": requested " + requested + ", available " + available);
        }
    }
}
