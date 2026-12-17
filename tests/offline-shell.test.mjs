import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import {
  SHELL_PLACEHOLDER,
  collectShellFiles,
  injectShell,
  shellVersion,
  writeOfflineShell,
} from "../tools/offline-manifest.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const TEMPLATE = readFileSync(join(ROOT, "public/sw.js"), "utf8");
const BUILD_DIR = join(ROOT, ".cloudflare/output/v1/workers/default/assets");

function fakeTree(t) {
  const dir = mkdtempSync(join(tmpdir(), "reprobox-shell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (rel, content) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  };
  put("index.html", "<script src=/assets/index-1.js></script>");
  put("sw.js", TEMPLATE);
  put("_headers", "# headers");
  put("assets/index-1.js", "app");
  put("assets/index-1.js.map", "{}");
  put("assets/index-1.css", "css");
  put("assets/vm-node-1.js", "worker");
  put("assets/billing-1.jar", "jar");
  put("v64/v86.wasm", "wasm");
  put("v64/v86-bochs-vga.js", "adapter");
  put("v64/bios/seabios.bin", "bios");
  put("v64/bios/vgabios.bin", "vga");
  put("artifacts/rootfs.img.zst", "vm image");
  return { dir, put };
}

test("shell list covers every browser entry and excludes sw, maps, headers and VM images", (t) => {
  const { dir } = fakeTree(t);
  assert.deepEqual(collectShellFiles(dir), [
    "/assets/billing-1.jar",
    "/assets/index-1.css",
    "/assets/index-1.js",
    "/assets/vm-node-1.js",
    "/index.html",
    "/v64/bios/seabios.bin",
    "/v64/bios/vgabios.bin",
    "/v64/v86-bochs-vga.js",
    "/v64/v86.wasm",
  ]);
});

test("version changes when content changes", (t) => {
  const { dir, put } = fakeTree(t);
  const files = collectShellFiles(dir);
  const v1 = shellVersion(dir, files);
  assert.equal(shellVersion(dir, files), v1, "stable");
  put("assets/index-1.css", "css changed");
  assert.notEqual(shellVersion(dir, files), v1);
});

test("injection replaces the placeholder exactly once and requires it", (t) => {
  const { dir } = fakeTree(t);
  const shell = writeOfflineShell(dir);
  const sw = readFileSync(join(dir, "sw.js"), "utf8");
  assert.ok(!sw.includes(SHELL_PLACEHOLDER));
  assert.ok(sw.includes(JSON.stringify(shell)));
  assert.deepEqual(shell.urls[0], "/");
  assert.throws(() => injectShell("no placeholder", shell), /placeholder/);
});

// --- Service worker behavior in a fake worker scope ---------------------------

class FakeCache {
  constructor() {
    this.entries = new Map();
  }
  async addAll(requests) {
    const responses = [];
    for (const r of requests) {
      const res = await globalFetch(r);
      if (!res.ok) throw new TypeError(`addAll failed for ${r.url}`);
      responses.push([new URL(r.url).pathname, res]);
    }
    for (const [k, v] of responses) this.entries.set(k, v);
  }
  async match(req) {
    const key = new URL(typeof req === "string" ? req : req.url, "http://app.test").pathname;
    const stored = this.entries.get(key);
    if (!stored) return undefined;
    const copy = stored.clone();
    // Like real CacheStorage, keep the redirected flag on matches.
    if (stored.redirected) Object.defineProperty(copy, "redirected", { value: true });
    return copy;
  }
}
let globalFetch;

function loadWorker(source, { fetchImpl, initialCaches = {} }) {
  const listeners = {};
  const store = new Map(Object.entries(initialCaches));
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new FakeCache());
      return store.get(name);
    },
    async keys() {
      return [...store.keys()];
    },
    async delete(name) {
      return store.delete(name);
    },
  };
  globalFetch = async (req) => {
    const url = new URL(typeof req === "string" ? req : req.url, "http://app.test");
    return fetchImpl(url);
  };
  const self = {
    location: new URL("http://app.test/sw.js"),
    clients: { claimed: 0, async claim() { this.claimed++; } },
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  // Worker scope: relative Request URLs resolve against the worker's origin.
  const WorkerRequest = class extends Request {
    constructor(input, init) {
      super(typeof input === "string" ? new URL(input, self.location) : input, init);
    }
  };
  vm.runInNewContext(source, { self, caches, fetch: globalFetch, Request: WorkerRequest, Response, URL, Promise, JSON, console });
  const dispatch = (type, extra = {}) => {
    const waits = [];
    let responded = null;
    const event = { ...extra, waitUntil: (p) => waits.push(p), respondWith: (p) => (responded = p) };
    listeners[type]?.(event);
    return { done: Promise.all(waits), responded };
  };
  return { dispatch, store, self };
}

function builtSource(t) {
  const { dir } = fakeTree(t);
  writeOfflineShell(dir);
  return { source: readFileSync(join(dir, "sw.js"), "utf8"), dir };
}

const ok = (dir) => (url) => {
  const p = join(dir, url.pathname === "/" ? "index.html" : url.pathname);
  return existsSync(p) ? new Response(readFileSync(p)) : new Response("missing", { status: 404 });
};

test("install precaches the complete shell under a versioned app cache", async (t) => {
  const { source, dir } = builtSource(t);
  const w = loadWorker(source, { fetchImpl: ok(dir) });
  await w.dispatch("install").done;
  const [name] = [...w.store.keys()];
  assert.match(name, /^reprobox-shell-[0-9a-f]{16}$/);
  // "/" stands in for /index.html.
  assert.equal(w.store.get(name).entries.size, collectShellFiles(dir).length);
  assert.ok(!w.store.get(name).entries.has("/index.html"), "never cache the redirecting /index.html");
});

test("a failed asset fetch rejects the install and leaves the prior cache usable", async (t) => {
  const { source, dir } = builtSource(t);
  const prior = new FakeCache();
  prior.entries.set("/index.html", new Response("old shell"));
  const w = loadWorker(source, {
    fetchImpl: (url) => (url.pathname.includes("vm-node") ? new Response("", { status: 500 }) : ok(dir)(url)),
    initialCaches: { "reprobox-shell-old": prior },
  });
  await assert.rejects(w.dispatch("install").done);
  assert.equal(await (await w.store.get("reprobox-shell-old").match("/index.html")).text(), "old shell");
});

test("activation removes only old Reprobox caches and keeps unrelated origin caches", async (t) => {
  const { source, dir } = builtSource(t);
  const w = loadWorker(source, {
    fetchImpl: ok(dir),
    initialCaches: {
      "reprobox-shell-old": new FakeCache(),
      "net-jvm-lab-shell-v1": new FakeCache(),
      "unrelated-app": new FakeCache(),
    },
  });
  await w.dispatch("install").done;
  await w.dispatch("activate").done;
  const names = [...w.store.keys()].sort();
  assert.equal(names.length, 2);
  assert.ok(names.includes("unrelated-app"));
  assert.ok(names.some((n) => /^reprobox-shell-[0-9a-f]{16}$/.test(n)));
  assert.equal(w.self.clients.claimed, 1);
});

test("offline navigation gets cached HTML; assets come from the active cache; artifacts bypass", async (t) => {
  const { source, dir } = builtSource(t);
  let online = true;
  const w = loadWorker(source, { fetchImpl: (url) => (online ? ok(dir)(url) : Promise.reject(new TypeError("offline"))) });
  await w.dispatch("install").done;
  await w.dispatch("activate").done;
  online = false;

  const nav = w.dispatch("fetch", { request: { method: "GET", url: "http://app.test/some/route", mode: "navigate" } });
  assert.match(await (await nav.responded).text(), /index-1\.js/);

  const asset = w.dispatch("fetch", { request: new Request("http://app.test/assets/vm-node-1.js") });
  assert.equal(await (await asset.responded).text(), "worker");

  const artifact = w.dispatch("fetch", { request: new Request("http://app.test/artifacts/rootfs.img.zst") });
  assert.equal(artifact.responded, null, "VM artifacts are not intercepted");
});

test("navigations never get a redirected response", async (t) => {
  const { source, dir } = builtSource(t);
  let online = true;
  const redirected = (res) => Object.defineProperty(res, "redirected", { value: true });
  const w = loadWorker(source, {
    fetchImpl: (url) => (online ? redirected(ok(dir)(url)) : Promise.reject(new TypeError("offline"))),
  });
  await w.dispatch("install").done;
  await w.dispatch("activate").done;
  online = false;
  const nav = await w.dispatch("fetch", { request: { method: "GET", url: "http://app.test/", mode: "navigate" } }).responded;
  assert.equal(nav.redirected, false);
  assert.match(await nav.text(), /index-1\.js/);
});

test("the unbuilt template (dev server) caches nothing and intercepts nothing", async () => {
  const w = loadWorker(TEMPLATE, { fetchImpl: () => new Response("x") });
  await w.dispatch("install").done;
  assert.equal(w.store.size, 0);
  const r = w.dispatch("fetch", { request: new Request("http://app.test/assets/a.js") });
  assert.equal(r.responded, null);
});

test("real production output: emitted sw.js lists exactly the client files", { skip: !existsSync(join(BUILD_DIR, "sw.js")) && "no build output" }, () => {
  const source = readFileSync(join(BUILD_DIR, "sw.js"), "utf8");
  assert.ok(!source.includes(SHELL_PLACEHOLDER), "build did not inject the shell (run npm run build)");
  const shell = JSON.parse(source.match(/const SHELL = (\{.*?\});/)[1]);
  const files = collectShellFiles(BUILD_DIR);
  assert.deepEqual(shell.urls, ["/", ...files.filter((u) => u !== "/index.html")]);
  assert.equal(shell.version, shellVersion(BUILD_DIR, files));
  assert.ok(files.includes("/index.html"), "HTML is versioned");
  assert.ok(!shell.urls.includes("/index.html"), "production redirects /index.html");
  for (const required of ["/", "/v64/v86.wasm", "/v64/v86-bochs-vga.js", "/v64/bios/seabios.bin", "/v64/bios/vgabios.bin"]) {
    assert.ok(shell.urls.includes(required), required);
  }
  for (const kind of [/\/assets\/index-.*\.js$/, /\/assets\/index-.*\.css$/, /\/assets\/vm-node-.*\.js$/, /\/assets\/l2-switch-.*\.js$/, /\/assets\/opfs-store-.*\.js$/]) {
    assert.ok(shell.urls.some((u) => kind.test(u)), String(kind));
  }
  assert.ok(!shell.urls.some((u) => u.startsWith("/artifacts/") || u.endsWith(".map") || u === "/sw.js" || u.includes("bundle")));
});
