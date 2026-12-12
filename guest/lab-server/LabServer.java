import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsParameters;
import com.sun.net.httpserver.HttpsServer;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.TrustManagerFactory;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

public class LabServer {
    private static final List<byte[]> LEAK_POOL = new ArrayList<>();
    private static final Object LOCK_A = new Object();
    private static final Object LOCK_B = new Object();

    public static void main(String[] args) throws Exception {
        int httpPort = Integer.parseInt(System.getProperty("lab.http.port", "8080"));
        int httpsPort = Integer.parseInt(System.getProperty("lab.https.port", "8443"));
        String tlsMode = System.getProperty("lab.tls.mode", "normal"); // normal | mtls | untrusted | expired | cipher
        String certDir = System.getProperty("lab.cert.dir", "/opt/lab/certs");

        HttpServer http = HttpServer.create(new InetSocketAddress("0.0.0.0", httpPort), 0);
        registerRoutes(http, tlsMode);
        http.setExecutor(Executors.newCachedThreadPool());
        http.start();

        SSLContext sslContext = buildSslContext(certDir, tlsMode);
        HttpsServer https = HttpsServer.create(new InetSocketAddress("0.0.0.0", httpsPort), 0);
        https.setHttpsConfigurator(new HttpsConfigurator(sslContext) {
            @Override
            public void configure(HttpsParameters params) {
                SSLParameters sslParams = getSSLContext().getDefaultSSLParameters();
                if ("mtls".equals(tlsMode)) {
                    sslParams.setNeedClientAuth(true);
                }
                if ("cipher".equals(tlsMode)) {
                    sslParams.setProtocols(new String[]{"TLSv1.2"});
                    sslParams.setCipherSuites(new String[]{"TLS_RSA_WITH_AES_128_CBC_SHA"});
                }
                params.setSSLParameters(sslParams);
            }
        });
        registerRoutes(https, tlsMode);
        https.setExecutor(Executors.newCachedThreadPool());
        https.start();

        System.out.println("LabServer ready http=" + httpPort + " https=" + httpsPort + " tlsMode=" + tlsMode);
    }

    private static SSLContext buildSslContext(String certDir, String tlsMode) throws Exception {
        String ksName = switch (tlsMode) {
            case "expired" -> "server-expired.p12";
            case "untrusted" -> "server-untrusted.p12";
            default -> "server.p12";
        };
        char[] pass = "changeit".toCharArray();

        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (FileInputStream fis = new FileInputStream(certDir + "/" + ksName)) {
            ks.load(fis, pass);
        }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        kmf.init(ks, pass);

        KeyStore ts = KeyStore.getInstance("PKCS12");
        try (FileInputStream fis = new FileInputStream(certDir + "/truststore.p12")) {
            ts.load(fis, pass);
        }
        TrustManagerFactory tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm());
        tmf.init(ts);

        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(kmf.getKeyManagers(), tmf.getTrustManagers(), null);
        return ctx;
    }

    private static void registerRoutes(HttpServer server, String tlsMode) {
        server.createContext("/health", ex -> respond(ex, 200, "ok tlsMode=" + tlsMode + "\n"));

        server.createContext("/fault/regex", ex -> {
            String query = ex.getRequestURI().getQuery();
            int len = 28;
            if (query != null && query.startsWith("n=")) {
                len = Math.min(34, Math.max(10, Integer.parseInt(query.substring(2))));
            }
            String input = "a".repeat(len) + "!";
            long t0 = System.nanoTime();
            boolean matched = Pattern.matches("^(a+)+$", input);
            long ms = (System.nanoTime() - t0) / 1_000_000;
            respond(ex, 200, "regex matched=" + matched + " len=" + len + " elapsedMs=" + ms + "\n");
        });

        server.createContext("/fault/leak", ex -> {
            String query = ex.getRequestURI().getQuery();
            int mb = 16;
            if (query != null && query.startsWith("mb=")) {
                mb = Math.min(128, Math.max(1, Integer.parseInt(query.substring(3))));
            }
            LEAK_POOL.add(new byte[mb * 1024 * 1024]);
            respond(ex, 200, "allocated=" + mb + "MB chunks=" + LEAK_POOL.size() + "\n");
        });

        server.createContext("/fault/deadlock", ex -> {
            Thread t1 = new Thread(() -> {
                synchronized (LOCK_A) {
                    sleepQuiet(100);
                    synchronized (LOCK_B) {
                        System.out.println("t1 acquired both");
                    }
                }
            }, "lab-deadlock-1");
            Thread t2 = new Thread(() -> {
                synchronized (LOCK_B) {
                    sleepQuiet(100);
                    synchronized (LOCK_A) {
                        System.out.println("t2 acquired both");
                    }
                }
            }, "lab-deadlock-2");
            t1.setDaemon(true);
            t2.setDaemon(true);
            t1.start();
            t2.start();
            respond(ex, 200, "deadlock triggered\n");
        });

        server.createContext("/fault/reset", ex -> {
            LEAK_POOL.clear();
            System.gc();
            respond(ex, 200, "reset ok\n");
        });
    }

    private static void sleepQuiet(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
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
