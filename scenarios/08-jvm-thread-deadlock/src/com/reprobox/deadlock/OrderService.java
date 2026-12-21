package com.reprobox.deadlock;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public final class OrderService {
    private static final InventoryLock INVENTORY_LOCK = new InventoryLock();
    private static final LedgerLock LEDGER_LOCK = new LedgerLock();
    private static final AtomicLong COMPLETED_ORDERS = new AtomicLong();

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getProperty("order.port", "8080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        server.createContext("/health", ex -> respond(ex, 200, "ok\n"));
        server.createContext("/stats", ex -> respond(
                ex,
                200,
                "workers=2 completedOrders=" + COMPLETED_ORDERS.get() + "\n"
        ));
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();

        // Barrier ensures both workers hold their first lock before requesting the second.
        CountDownLatch barrier = new CountDownLatch(2);

        Thread alpha = new Thread(() -> {
            synchronized (INVENTORY_LOCK) {
                barrier.countDown();
                awaitQuietly(barrier);
                synchronized (LEDGER_LOCK) {
                    COMPLETED_ORDERS.incrementAndGet();
                }
            }
        }, "order-worker-alpha");
        alpha.setDaemon(true);

        Thread beta = new Thread(() -> {
            synchronized (LEDGER_LOCK) {
                barrier.countDown();
                awaitQuietly(barrier);
                synchronized (INVENTORY_LOCK) {
                    COMPLETED_ORDERS.incrementAndGet();
                }
            }
        }, "order-worker-beta");
        beta.setDaemon(true);

        alpha.start();
        beta.start();

        System.out.println("OrderService ready port=" + port);
    }

    private static void awaitQuietly(CountDownLatch latch) {
        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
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
