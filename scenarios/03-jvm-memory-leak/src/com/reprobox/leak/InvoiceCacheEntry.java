package com.reprobox.leak;

public final class InvoiceCacheEntry {
    private final String invoiceId;
    private final byte[] payload;

    public InvoiceCacheEntry(String invoiceId, int sizeBytes) {
        this.invoiceId = invoiceId;
        this.payload = new byte[sizeBytes];
    }

    public String getInvoiceId() {
        return invoiceId;
    }

    public int getSizeBytes() {
        return payload.length;
    }
}
