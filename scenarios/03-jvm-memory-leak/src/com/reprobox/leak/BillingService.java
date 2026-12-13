package com.reprobox.leak;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public final class BillingService {
    private static final int ENTRY_SIZE_BYTES = 64 * 1024;
    private static final int MAX_RETAINED_ENTRIES = 1100;
    private static final Map<String, InvoiceCacheEntry> AUDIT_CACHE = new ConcurrentHashMap<>();
    private static final AtomicLong SEQ = new AtomicLong();

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getProperty("billing.port", "8080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        server.createContext("/health", ex -> respond(ex, 200, "ok\n"));
        server.createContext("/stats", ex -> respond(
                ex,
                200,
                "cachedEntries=" + AUDIT_CACHE.size() + " retainedKb=" + (AUDIT_CACHE.size() * 64) + "\n"
        ));
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();

        Thread producer = new Thread(() -> {
            while (true) {
                if (AUDIT_CACHE.size() < MAX_RETAINED_ENTRIES) {
                    long id = SEQ.incrementAndGet();
                    String key = "inv-" + id;
                    AUDIT_CACHE.put(key, new InvoiceCacheEntry(key, ENTRY_SIZE_BYTES));
                }
                try {
                    Thread.sleep(350);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }, "billing-audit-worker");
        producer.setDaemon(true);
        producer.start();

        System.out.println("BillingService ready port=" + port);
    }

    private static void respond(HttpExchange ex, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = ex.getResponseBody()) {
            os.write(bytes);
        }
    }
}
