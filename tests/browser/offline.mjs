// Offline launch smoke test against the production build.
//
//   npm run build && node tests/browser/offline.mjs
//
// Serves only the built client tree plus local guest/out/artifacts over
// loopback, visits once in a brand-new Chromium profile, clears the HTTP
// cache, takes the server down and goes offline, then reloads and boots
// Linux nodes from the service worker cache and OPFS.
//
// Env: CLIENT_DIR (default .cloudflare/output/v1/workers/default/assets),
//      ARTIFACTS_DIR (default guest/out/artifacts), HEADED=1 to watch.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { chromium } from "playwright";
import { IMAGE_FORMAT } from "../../src/lib/artifact-url.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const CLIENT_DIR = resolve(process.env.CLIENT_DIR ?? join(ROOT, ".cloudflare/output/v1/workers/default/assets"));
const ARTIFACTS_DIR = resolve(process.env.ARTIFACTS_DIR ?? join(ROOT, "guest/out/artifacts"));
const SYNC_TIMEOUT_MS = 300_000;
const BOOT_TIMEOUT_MS = 120_000;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function fail(phase, message) {
  throw new Error(`[${phase}] ${message}`);
}

for (const [dir, what] of [[CLIENT_DIR, "client build (run npm run build)"], [ARTIFACTS_DIR, "guest artifacts"]]) {
  if (!existsSync(dir)) fail("setup", `missing ${what}: ${dir}`);
}
for (const f of ["manifest.json", "base.state.zst", "rootfs.img.zst"]) {
  if (!existsSync(join(ARTIFACTS_DIR, IMAGE_FORMAT, f))) fail("setup", `missing ${IMAGE_FORMAT}/${f} in ${ARTIFACTS_DIR}`);
}

function safeJoin(base, urlPath) {
  const p = resolve(base, `.${decodeURIComponent(urlPath)}`);
  return p === base || p.startsWith(base + sep) ? p : null;
}

function serve() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    // Mirrors Cloudflare's default html_handling (auto-trailing-slash).
    if (url.pathname === "/index.html") {
      res.writeHead(307, { location: "/" }).end();
      return;
    }
    let file;
    let headers = {};
    if (url.pathname.startsWith("/artifacts/")) {
      // Mirrors worker/index.ts: stable keys, always revalidated.
      file = safeJoin(ARTIFACTS_DIR, url.pathname.slice("/artifacts".length));
      headers["cache-control"] = "no-cache";
    } else {
      file = safeJoin(CLIENT_DIR, url.pathname);
      if (!file || !existsSync(file) || statSync(file).isDirectory()) {
        // Cloudflare single-page-application fallback
        file = url.pathname.includes(".") ? null : join(CLIENT_DIR, "index.html");
      }
    }
    if (!file || !existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404).end("not found");
      return;
    }
    const body = readFileSync(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "content-length": body.byteLength,
      ...headers,
    });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

function emittedShellFiles() {
  const out = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = `${prefix}/${name}`;
      if (statSync(full).isDirectory()) walk(full, rel);
      else if (/\.(js|css|wasm|bin)$/.test(name) && name !== "sw.js") out.push(rel);
    }
  };
  walk(CLIENT_DIR, "");
  return out.sort();
}

async function main() {
  let server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = mkdtempSync(join(tmpdir(), "reprobox-offline-"));
  const context = await chromium.launchPersistentContext(profile, { headless: !process.env.HEADED });
  const failedAppRequests = [];
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.on("requestfailed", (r) => {
      const u = new URL(r.url());
      if (u.origin === origin && !u.pathname.startsWith("/artifacts/")) failedAppRequests.push(u.pathname);
    });
    page.on("response", (r) => {
      const u = new URL(r.url());
      if (u.origin === origin && !u.pathname.startsWith("/artifacts/") && r.status() >= 400) {
        failedAppRequests.push(`${u.pathname} (${r.status()})`);
      }
    });

    // --- 1. One online visit --------------------------------------------------
    console.log(`online visit ${origin}`);
    await page.goto(origin, { waitUntil: "load" });
    await page
      .evaluate(() => navigator.serviceWorker.ready.then(() => true))
      .catch(() => fail("online", "service worker never became ready"));
    await page
      .getByText("OPFS Cached")
      .waitFor({ timeout: SYNC_TIMEOUT_MS })
      .catch(() => fail("online", "OPFS sync did not finish"));

    const cached = await page.evaluate(async () => {
      const urls = [];
      for (const name of await caches.keys()) {
        for (const req of await (await caches.open(name)).keys()) urls.push(new URL(req.url).pathname);
      }
      return { names: await caches.keys(), urls };
    });
    const missing = emittedShellFiles().filter((p) => !cached.urls.includes(p));
    console.log(`caches ${JSON.stringify(cached.names)}; emitted shell files missing from CacheStorage: ${missing.length}`);
    for (const m of missing) console.log(`  missing ${m}`);
    assert.ok(!cached.urls.some((u) => u.startsWith("/artifacts/")), "VM artifacts must not be in CacheStorage");

    // --- 2. Go offline: drop HTTP cache, stop the server, emulate offline -------
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.clearBrowserCache");
    await new Promise((r) => server.close(r));
    server = null;
    await context.setOffline(true);
    console.log("offline reload");
    await page.reload({ waitUntil: "load" }).catch((e) => fail("offline reload", e.message));
    const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
    if (!controlled) fail("offline reload", "page is not controlled by the service worker");
    await page
      .getByRole("tab", { name: "Sandbox" })
      .waitFor({ timeout: 30_000 })
      .catch(() => fail("offline reload", `app did not render; failed requests: ${failedAppRequests.join(", ")}`));
    await page
      .getByText("OPFS Cached")
      .waitFor({ timeout: 60_000 })
      .catch(() => fail("offline reload", "cached VM images not accepted offline"));

    // --- 3. Boot, reset and boot again offline -----------------------------------
    await page.getByRole("tab", { name: "Sandbox" }).click();
    await bootAndCheck(page, "node-1");

    console.log("offline reset");
    await page.getByRole("button", { name: "Reset Snapshot" }).click();
    await waitReady(page, "node-1", "reset");
    await shellCheck(page, "node-1", "after reset");

    await bootAndCheck(page, "node-2");

    if (failedAppRequests.length) fail("offline", `failed app requests: ${failedAppRequests.join(", ")}`);
    console.log("PASS: one online visit was enough for offline reload, boot, reset and a second boot");
  } finally {
    await context.close();
    if (server) await new Promise((r) => server.close(r));
    rmSync(profile, { recursive: true, force: true });
  }
}

async function waitReady(page, nodeId, phase) {
  const tab = page.locator(".node-tab", { hasText: nodeId });
  await tab
    .locator(".tab-meta", { hasText: /^\d+ms$/ })
    .waitFor({ timeout: BOOT_TIMEOUT_MS })
    .catch(() => fail(phase, `${nodeId} never reached ready`));
}

async function shellCheck(page, nodeId, phase) {
  await page.locator(".node-tab", { hasText: nodeId }).click();
  const slot = page.locator(".terminal-slot:visible .terminal-host");
  await slot.click();
  // Split the expected value so the echoed command cannot satisfy the check.
  await page.keyboard.type("echo RBX$((40+2))OK\n");
  await slot
    .locator(".xterm-rows", { hasText: "RBX42OK" })
    .waitFor({ timeout: 60_000 })
    .catch(() => fail(phase, `${nodeId} shell did not answer`));
}

async function bootAndCheck(page, nodeId) {
  console.log(`offline boot ${nodeId}`);
  await page.getByRole("button", { name: "+ Linux Net/TLS Node" }).click();
  await waitReady(page, nodeId, `boot ${nodeId}`);
  await shellCheck(page, nodeId, `boot ${nodeId}`);
}

main().catch((err) => {
  console.error(`FAIL ${err.message}`);
  process.exit(1);
});
