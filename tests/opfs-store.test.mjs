import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
  OPFS_DIR,
  buildRecord,
  findActiveGeneration,
  parseRecord,
  openActivePair,
  validateManifest,
  writeFileFully,
} from "../src/lib/artifact-store.ts";
import { IMAGE_FORMAT, MANIFEST_URL } from "../src/lib/artifact-url.ts";
import { CrashError, FakeLocks, FakeOpfs, openOpfsWorker } from "./fixtures/opfs.mjs";

const sha = (b) => createHash("sha256").update(b).digest("hex");

function release(tag, stateLen, rootfsLen) {
  const state = Uint8Array.from({ length: stateLen }, (_, i) => (i * 7 + tag) & 0xff);
  const rootfs = Uint8Array.from({ length: rootfsLen }, (_, i) => (i * 13 + tag) & 0xff);
  const files = {
    "base.state.zst": new Uint8Array(zstdCompressSync(state)),
    "rootfs.img.zst": new Uint8Array(zstdCompressSync(rootfs)),
  };
  const manifest = {
    version: 1,
    generatedAt: `release-${tag}`,
    artifacts: {
      "base.state.zst": { bytes: files["base.state.zst"].length, uncompressedBytes: stateLen, sha256: sha(files["base.state.zst"]) },
      "rootfs.img.zst": { bytes: files["rootfs.img.zst"].length, uncompressedBytes: rootfsLen, sha256: sha(files["rootfs.img.zst"]) },
    },
  };
  return { tag, state, rootfs, files, manifest };
}

const A = release(1, 3000, 5000);
const B = release(2, 3100, 5200);

/** Fake network serving one release at the stable manifest path. */
function network(initial) {
  const net = { current: initial, online: true, requests: [], override: null };
  net.fetch = async (url, init = {}) => {
    net.requests.push({ url: String(url), cache: init.cache });
    if (!net.online) throw new TypeError("Failed to fetch");
    const u = new URL(String(url), "https://lab.test");
    assert.equal(u.host, "lab.test", "requests must stay on the app origin");
    if (u.pathname === MANIFEST_URL) {
      return new Response(JSON.stringify(net.current.manifest));
    }
    const key = u.pathname.slice(`/artifacts/${IMAGE_FORMAT}/`.length);
    const body = net.override?.(key, init.cache, u) ?? net.current.files[key];
    if (!body) return new Response("missing", { status: 404 });
    return new Response(body);
  };
  return net;
}

async function setup(t, rel = A) {
  const fs = new FakeOpfs();
  const locks = new FakeLocks();
  const net = network(rel);
  const worker = await openOpfsWorker(t, { fs, locks, fetchImpl: net.fetch });
  return { fs, locks, net, worker };
}

async function activePair(fs, locks) {
  const pair = await openActivePair(fs.root, locks);
  try {
    return {
      state: new Uint8Array(await pair.state.arrayBuffer()),
      rootfs: new Uint8Array(await pair.rootfs.arrayBuffer()),
      sequence: pair.sequence,
    };
  } finally {
    pair.release();
  }
}

function assertPairIs(pair, rel) {
  assert.deepEqual(pair.state, rel.state, `state from release ${rel.tag}`);
  assert.deepEqual(pair.rootfs, rel.rootfs, `rootfs from release ${rel.tag}`);
}

const imageRequests = (net) => net.requests.filter((r) => !r.url.endsWith("manifest.json"));

// --- Writer -------------------------------------------------------------------

test("partial writes complete and handles close", async () => {
  const fs = new FakeOpfs();
  fs.faults.maxWriteChunk = 7;
  const h = await fs.root.getFileHandle("x", { create: true });
  const data = Uint8Array.from({ length: 100 }, (_, i) => i);
  await writeFileFully(h, data);
  assert.deepEqual(h.data, data);
  assert.equal(fs.openHandles, 0);
});

test("zero progress and wrong sizes reject; handles still close", async () => {
  const fs = new FakeOpfs();
  const h = await fs.root.getFileHandle("x", { create: true });
  fs.faults.zeroProgress = true;
  await assert.rejects(writeFileFully(h, new Uint8Array(10)), /no progress/);
  fs.faults.zeroProgress = false;
  fs.faults.sizeDelta = -1;
  await assert.rejects(writeFileFully(h, new Uint8Array(10)), /expected 10/);
  assert.equal(fs.openHandles, 0);
});

test("manifest validation requires both entries, digests and lengths", () => {
  assert.ok(validateManifest(A.manifest));
  const without = structuredClone(A.manifest);
  delete without.artifacts["rootfs.img.zst"];
  assert.throws(() => validateManifest(without), /missing rootfs/);
  const badSha = structuredClone(A.manifest);
  badSha.artifacts["base.state.zst"].sha256 = "nope";
  assert.throws(() => validateManifest(badSha), /SHA-256/);
  const badLen = structuredClone(A.manifest);
  badLen.artifacts["base.state.zst"].uncompressedBytes = 0;
  assert.throws(() => validateManifest(badLen), /lengths/);
});

test("malformed or tampered records are ignored", async () => {
  const payload = { format: 1, sequence: 1, files: { "base.state": { sha256: "a".repeat(64), bytes: 1 }, "rootfs.img": { sha256: "b".repeat(64), bytes: 2 } } };
  const record = await buildRecord(payload);
  assert.ok(await parseRecord(JSON.stringify(record)));
  assert.equal(await parseRecord("{not json"), null);
  assert.equal(await parseRecord(JSON.stringify(record).slice(0, 20)), null, "first marker bytes only");
  assert.equal(await parseRecord(JSON.stringify({ ...record, sequence: 2 })), null, "checksum mismatch");
  assert.equal(await parseRecord(JSON.stringify({ ...record, format: 99 })), null);
});

// --- Sync through the worker ----------------------------------------------------

test("first sync installs A with revalidated manifest and digest URLs", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assertPairIs(await activePair(fs, locks), A);
  assert.equal(net.requests[0].cache, "no-cache", "manifest bypasses fresh HTTP cache entries");
  assert.deepEqual(
    imageRequests(net).map((r) => r.url).sort(),
    [
      `/artifacts/${IMAGE_FORMAT}/base.state.zst?sha256=${A.manifest.artifacts["base.state.zst"].sha256}`,
      `/artifacts/${IMAGE_FORMAT}/rootfs.img.zst?sha256=${A.manifest.artifacts["rootfs.img.zst"].sha256}`,
    ],
  );
});

test("unchanged hashes skip artifact fetch", async (t) => {
  const { net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.requests.length = 0;
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assert.equal(imageRequests(net).length, 0);
});

test("release B under the same manifest path replaces A; A kept as previous", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.current = B;
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assertPairIs(await activePair(fs, locks), B);
  const gens = fs.paths().filter((p) => p.endsWith("complete.json"));
  assert.equal(gens.length, 2, "previous complete generation retained");
});

test("stale bytes on B's first attempt are retried once bypassing the cache", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.current = B;
  net.requests.length = 0;
  net.override = (key, cache) => (cache === "reload" ? undefined : A.files[key]);
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assertPairIs(await activePair(fs, locks), B);
  assert.deepEqual(
    imageRequests(net).filter((r) => r.url.includes("base.state")).map((r) => r.cache),
    ["default", "reload"],
  );
});

test("persistent mismatch writes nothing, keeps A usable and reports the failed update", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  const before = fs.paths();
  net.current = B;
  net.override = (key) => A.files[key];
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "ready", "the previous release still unlocks the app");
  assert.match(result.updateError, /SHA-256 mismatch/);
  assert.deepEqual(fs.paths(), before, "no staging left and no bytes for the rejected object");
  assertPairIs(await activePair(fs, locks), A);
  // The next sync retries and clears the warning.
  net.override = null;
  assert.equal((await worker.request({ type: "sync" })).updateError, undefined);
  assertPairIs(await activePair(fs, locks), B);
});

test("persistent mismatch without a previous release is fatal", async (t) => {
  const { fs, net, worker } = await setup(t, B);
  net.override = (key) => A.files[key];
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "error");
  assert.match(result.message, /SHA-256 mismatch/);
  assert.deepEqual(fs.paths(), []);
});

test("a failed download during an update keeps the previous release usable", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.current = { ...B, files: { "base.state.zst": B.files["base.state.zst"] } }; // rootfs 404s
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "ready");
  assert.match(result.updateError, /HTTP 404/);
  assertPairIs(await activePair(fs, locks), A);
});

test("offline restart uses the complete prior pair", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.online = false;
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assertPairIs(await activePair(fs, locks), A);
});

test("offline without a trustworthy pair asks to reconnect", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  net.online = false;
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "error");
  assert.match(result.message, /Reconnect/);
  await assert.rejects(openActivePair(fs.root, locks), /Reconnect/);
});

test("the cache of an older image format is replaced, not booted", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  const old = await fs.root.getDirectoryHandle("net-jvm-lab-v1", { create: true });
  (await old.getFileHandle("base.state", { create: true })).data = A.state.slice();

  net.online = false;
  assert.equal((await worker.request({ type: "sync" })).type, "error");
  assert.ok(fs.paths().includes("net-jvm-lab-v1/base.state"), "kept while nothing can replace it");

  net.online = true;
  assert.equal((await worker.request({ type: "sync" })).type, "ready");
  assertPairIs(await activePair(fs, locks), A);
  assert.ok(!fs.paths().some((path) => path.startsWith("net-jvm-lab-v1")));
});

for (const [label, crash] of [
  ["after the disk image", (op, f) => op === "flush" && f?.name === "rootfs.img"],
  ["after the state image", (op, f) => op === "flush" && f?.name === "base.state"],
  ["after the first record bytes", (() => { let n = 0; return (op, f) => op === "write" && f?.name === "complete.json" && ++n === 2; })()],
  ["at the final record flush", (op, f) => op === "flush" && f?.name === "complete.json"],
]) {
  test(`crash ${label} never exposes half a pair`, async (t) => {
    const { fs, locks, net, worker } = await setup(t);
    await worker.request({ type: "sync" });
    net.current = B;
    fs.faults.maxWriteChunk = 16; // record written in several pieces
    fs.faults.crash = crash;
    await worker.request({ type: "sync" }).catch(() => {});
    assert.ok(fs.frozen, "crash happened");
    fs.restart();
    fs.faults.maxWriteChunk = Infinity;
    const pair = await activePair(fs, locks);
    const isA = pair.state.length === A.state.length;
    assertPairIs(pair, isA ? A : B);
    // A later online sync recovers B and removes the abandoned staging directory.
    assert.equal((await worker.request({ type: "sync" })).type, "ready");
    assertPairIs(await activePair(fs, locks), B);
    const lab = await fs.root.getDirectoryHandle(OPFS_DIR);
    for await (const [name, h] of lab.entries()) {
      if (h.kind === "directory") assert.ok(h.children.has("complete.json"), `abandoned ${name} cleaned`);
    }
  });
}

test("quota refusal cleans only this attempt and leaves A usable", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  const before = fs.paths();
  net.current = B;
  fs.faults.quotaBytes = fs.usedBytes() + 4000;
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "ready");
  assert.match(result.updateError, /quota/i);
  assert.deepEqual(fs.paths(), before);
  assertPairIs(await activePair(fs, locks), A);
});

test("explicit clear removes the cache", async (t) => {
  const { fs, locks, worker } = await setup(t);
  await worker.request({ type: "sync" });
  assert.equal((await worker.request({ type: "clear" })).type, "cleared");
  assert.deepEqual(fs.paths(), []);
  await assert.rejects(openActivePair(fs.root, locks), /Reconnect/);
});

test("releases read by a running VM survive cleanup and clear until released", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  const C = release(3, 3200, 5400);
  const D = release(4, 3300, 5600);
  await worker.request({ type: "sync" });
  const vm = await openActivePair(fs.root, locks);
  const records = () => fs.paths().filter((p) => p.endsWith("complete.json")).length;
  for (const next of [B, C]) {
    net.current = next;
    assert.equal((await worker.request({ type: "sync" })).type, "ready");
  }
  assert.equal(records(), 3, "A is beyond the retention limit but still in use");
  await worker.request({ type: "clear" });
  assert.equal(records(), 1, "clear leaves only the generation in use");

  vm.release();
  await new Promise((r) => setImmediate(r));
  for (const next of [B, C, D]) {
    net.current = next;
    await worker.request({ type: "sync" });
  }
  assert.equal(records(), 2, "A is removed once no VM uses it");
  assertPairIs(await activePair(fs, locks), D);
});

test("two tabs syncing at once serialize; the second skips the download", async (t) => {
  const { net, worker, locks } = await setup(t);
  const [r1, r2] = await Promise.all([worker.request({ type: "sync" }), worker.request({ type: "sync" })]);
  assert.equal(r1.type, "ready");
  assert.equal(r2.type, "ready");
  assert.equal(imageRequests(net).length, 2, "images fetched once");
  assert.deepEqual(locks.log.slice(0, 2), ["grant exclusive", "release exclusive"]);
});

test("a boot overlapping a sync and cleanup reads one release only", async (t) => {
  const { fs, locks, net, worker } = await setup(t);
  await worker.request({ type: "sync" });
  net.current = B;
  const boot = activePair(fs, locks);
  const sync = worker.request({ type: "sync" });
  const pair = await boot;
  await sync;
  assertPairIs(pair, A);
  assertPairIs(await activePair(fs, locks), B);
});

test("unrecognized directories are left alone", async (t) => {
  const { fs, net, worker } = await setup(t);
  const lab = await fs.root.getDirectoryHandle(OPFS_DIR, { create: true });
  await lab.getDirectoryHandle("user-notes", { create: true });
  await worker.request({ type: "sync" });
  net.current = B;
  await worker.request({ type: "sync" });
  assert.ok(lab.children.has("user-notes"));
});

test("missing Web Locks support is reported, not raced", async (t) => {
  const fs = new FakeOpfs();
  const net = network(A);
  const worker = await openOpfsWorker(t, { fs, locks: undefined, fetchImpl: net.fetch });
  const result = await worker.request({ type: "sync" });
  assert.equal(result.type, "error");
  assert.match(result.message, /Web Locks/);
  await assert.rejects(openActivePair(fs.root, undefined), /Web Locks/);
});

test("findActiveGeneration ignores sizes that disagree with the record", async (t) => {
  const { fs, worker } = await setup(t);
  await worker.request({ type: "sync" });
  const lab = await fs.root.getDirectoryHandle(OPFS_DIR);
  const gen = await findActiveGeneration(lab);
  gen.dir.children.get("rootfs.img").data = new Uint8Array(10);
  assert.equal(await findActiveGeneration(lab), null);
  assert.ok(CrashError);
});
