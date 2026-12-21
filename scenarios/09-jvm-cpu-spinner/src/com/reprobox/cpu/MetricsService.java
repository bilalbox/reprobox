package com.reprobox.cpu;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public final class MetricsService {
    private static final AtomicLong DIGEST_ROUNDS = new AtomicLong();

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getProperty("metrics.port", "8080"));
        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        server.createContext("/health", ex -> respond(ex, 200, "ok\n"));
        server.createContext("/stats", ex -> respond(
                ex,
                200,
                "digestRounds=" + DIGEST_ROUNDS.get() + "\n"
        ));
        server.setExecutor(Executors.newCachedThreadPool());
        server.start();

        Thread digestThread = new Thread(new DigestWorker(DIGEST_ROUNDS), "metrics-digest-worker");
        digestThread.setDaemon(true);
        digestThread.start();

        Thread heartbeatThread = new Thread(() -> {
            while (!Thread.currentThread().isInterrupted()) {
                try {
                    Thread.sleep(2000);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }, "metrics-heartbeat");
        heartbeatThread.setDaemon(true);
        heartbeatThread.start();

        System.out.println("MetricsService ready port=" + port);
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
