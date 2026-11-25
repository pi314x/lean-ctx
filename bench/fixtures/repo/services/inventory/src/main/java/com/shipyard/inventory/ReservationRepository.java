package com.shipyard.inventory;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;

/** Stores reservations. The in-memory version backs tests and local runs. */
public class ReservationRepository {
    private final ConcurrentHashMap<String, List<InventoryService.Reservation>> byOrder = new ConcurrentHashMap<>();

    public void save(InventoryService.Reservation reservation) {
        byOrder.computeIfAbsent(reservation.orderId(), k -> new ArrayList<>()).add(reservation);
    }

    public List<InventoryService.Reservation> findByOrder(String orderId) {
        return new ArrayList<>(byOrder.getOrDefault(orderId, List.of()));
    }

    public List<InventoryService.Reservation> findAll() {
        List<InventoryService.Reservation> all = new ArrayList<>();
        byOrder.values().forEach(all::addAll);
        return all;
    }

    public void delete(InventoryService.Reservation reservation) {
        byOrder.computeIfPresent(reservation.orderId(), (k, list) -> {
            list.remove(reservation);
            return list.isEmpty() ? null : list;
        });
    }

    /** Sum of quantities of reservations for a SKU that have not expired at `now`. */
    public int activeQuantity(String warehouse, String sku, Instant now) {
        int total = 0;
        for (InventoryService.Reservation r : findAll()) {
            if (r.warehouse().equals(warehouse) && r.sku().equals(sku) && r.expiresAt().isAfter(now)) {
                total += r.quantity();
            }
        }
        return total;
    }
}
