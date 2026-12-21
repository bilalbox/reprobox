package com.reprobox.cpu;

import java.util.concurrent.atomic.AtomicLong;

public final class DigestWorker implements Runnable {
    private final AtomicLong rounds;
    private volatile long sink;

    public DigestWorker(AtomicLong rounds) {
        this.rounds = rounds;
    }

    @Override
    public void run() {
        long seed = 0x517cc1b727220a95L;
        while (!Thread.currentThread().isInterrupted()) {
            // Spend ~25ms busy in recomputeDigest, then briefly yield so the single-vCPU
            // lab shell and diagnostic tools (jstack/jcmd/JFR) stay responsive.
            long deadline = System.nanoTime() + 25_000_000L;
            while (System.nanoTime() < deadline) {
                seed = recomputeDigest(seed);
                rounds.incrementAndGet();
            }
            sink = seed;
            try {
                Thread.sleep(5);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    private long recomputeDigest(long input) {
        long h = input;
        for (int i = 0; i < 4096; i++) {
            h ^= (h >>> 30);
            h *= 0xbf58476d1ce4e5b9L;
            h ^= (h >>> 27);
            h *= 0x94d049bb133111ebL;
            h ^= (h >>> 31);
            h += i;
        }
        return h;
    }

    public long getSink() {
        return sink;
    }
}
