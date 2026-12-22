import assert from "node:assert/strict";
import test from "node:test";
import { IMAGE_FORMAT, artifactUrl } from "../src/lib/artifact-url.ts";

const { default: worker } = await import("../worker/index.ts");

function fakeBucket(objects) {
  const calls = [];
  return {
    calls,
    async get(key, options) {
      calls.push({ key, options });
      const data = objects[key];
      if (!data) return null;
      let range;
      let body = data;
      const header = options?.range?.get?.("range");
      if (header) {
        const m = header.match(/^bytes=(\d+)-(\d+)$/);
        const offset = Number(m[1]);
        const length = Number(m[2]) - offset + 1;
        range = { offset, length };
        body = data.subarray(offset, offset + length);
      }
      return {
        size: data.byteLength,
        httpEtag: `"etag-${key}"`,
        range,
        body: new Blob([body]).stream(),
        writeHttpMetadata(headers) {
          headers.set("content-type", "application/octet-stream");
        },
      };
    },
  };
}

const MANIFEST = new TextEncoder().encode('{"version":1}');
const IMAGE = Uint8Array.from({ length: 64 }, (_, i) => i);
const env = () => ({ VM_IMAGES: fakeBucket({ "manifest.json": MANIFEST, "rootfs.img.zst": IMAGE }) });

async function call(path, init, e = env()) {
  return worker.fetch(new Request(`https://lab.test${path}`, init), e);
}

for (const path of ["/artifacts/manifest.json", "/artifacts/rootfs.img.zst", `/artifacts/rootfs.img.zst?sha256=${"a".repeat(64)}`]) {
  test(`GET ${path} must be revalidated and keeps identity headers`, async () => {
    const res = await call(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    assert.doesNotMatch(res.headers.get("cache-control"), /immutable|max-age=31536000/);
    assert.ok(res.headers.get("etag"));
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    const body = new Uint8Array(await res.arrayBuffer());
    assert.equal(res.headers.get("content-length"), String(body.byteLength));
  });
}

test("query parameters do not change the R2 key", async () => {
  const e = env();
  await call(`/artifacts/rootfs.img.zst?sha256=${"b".repeat(64)}`, undefined, e);
  assert.equal(e.VM_IMAGES.calls[0].key, "rootfs.img.zst");
});

test("HEAD has no body but full length metadata", async () => {
  const res = await call("/artifacts/rootfs.img.zst", { method: "HEAD" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(IMAGE.byteLength));
  assert.equal(res.body, null);
  assert.equal(res.headers.get("cache-control"), "no-cache");
});

test("valid range returns 206 with offset and length", async () => {
  const res = await call("/artifacts/rootfs.img.zst", { headers: { range: "bytes=8-15" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 8-15/${IMAGE.byteLength}`);
  assert.equal(res.headers.get("content-length"), "8");
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), IMAGE.subarray(8, 16));
  assert.equal(res.headers.get("cache-control"), "no-cache");
});

test("missing object and missing key", async () => {
  assert.equal((await call("/artifacts/nope.zst")).status, 404);
  assert.equal((await call("/artifacts/")).status, 400);
});

test("artifact URLs carry the digest and differ per release", () => {
  const a = artifactUrl("rootfs.img.zst", "a".repeat(64));
  const b = artifactUrl("rootfs.img.zst", "b".repeat(64));
  assert.equal(a, `/artifacts/${IMAGE_FORMAT}/rootfs.img.zst?sha256=${"a".repeat(64)}`);
  assert.notEqual(a, b);
  assert.throws(() => artifactUrl("rootfs.img.zst", "xyz"), /SHA-256/);
  assert.throws(() => artifactUrl("../x", "a".repeat(64)), /key/);
});
