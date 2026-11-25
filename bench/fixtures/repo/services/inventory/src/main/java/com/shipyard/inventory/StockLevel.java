package com.shipyard.inventory;

/** On-hand quantity and reorder settings for one SKU in one warehouse. */
public class StockLevel {
    private final String warehouse;
    private final String sku;
    private int onHand;
    private int reorderPoint = 10;
    private int reorderQuantity = 50;

    public StockLevel(String warehouse, String sku) {
        this.warehouse = warehouse;
        this.sku = sku;
    }

    public String getWarehouse() {
        return warehouse;
    }

    public String getSku() {
        return sku;
    }

    public int getOnHand() {
        return onHand;
    }

    public void setOnHand(int onHand) {
        this.onHand = onHand;
    }

    public int getReorderPoint() {
        return reorderPoint;
    }

    /** The reorder quantity must cover at least the reorder point. */
    public void setReorderPolicy(int reorderPoint, int reorderQuantity) {
        if (reorderQuantity < reorderPoint) {
            throw new IllegalArgumentException("reorder quantity must be at least the reorder point");
        }
        this.reorderPoint = reorderPoint;
        this.reorderQuantity = reorderQuantity;
    }

    public int getReorderQuantity() {
        return reorderQuantity;
    }
}
