import assert from "node:assert/strict";
import test from "node:test";
import { encodePcapng } from "../src/lib/pcapng.ts";
import { MAX_UPLOAD_BYTES, buildUploadFrame, crc32Ieee } from "../src/lib/upload-frame.ts";

const ascii = (s) => new TextEncoder().encode(s);

function parseBlocks(buffer) {
  const view = new DataView(buffer);
  const blocks = [];
  let offset = 0;
  while (offset < buffer.byteLength) {
    const type = view.getUint32(offset, true);
    const len = view.getUint32(offset + 4, true);
    assert.equal(len % 4, 0, `block at ${offset} is not 32-bit aligned`);
    assert.equal(view.getUint32(offset + len - 4, true), len, "trailing length mismatch");
    blocks.push({ type, len, offset });
    offset += len;
  }
  assert.equal(offset, buffer.byteLength);
  return { view, blocks };
}

test("crc32 of 123456789 is the IEEE check value", () => {
  assert.equal(crc32Ieee(ascii("123456789")), 0xcbf43926);
});

test("upload frame layout carries big-endian length and crc", () => {
  const data = ascii("hello");
  const frame = buildUploadFrame("/tmp/x", data);
  assert.deepEqual([...frame.subarray(0, 4)], [0x55, 0x50, 0x4c, 0x44]);
  assert.equal(frame[4], 1);
  assert.equal((frame[6] << 8) | frame[7], 6);
  const view = new DataView(frame.buffer, frame.byteOffset);
  assert.equal(view.getUint32(8 + 6), data.length);
  assert.equal(view.getUint32(frame.length - 4), crc32Ieee(data));
});

test("upload frame rejects bad paths and oversized payloads", () => {
  assert.throws(() => buildUploadFrame("", ascii("x")), /path length/);
  assert.throws(() => buildUploadFrame("relative", ascii("x")), /absolute/);
  assert.throws(() => buildUploadFrame("/tmp/../etc/x", ascii("x")), /\.\./);
  assert.throws(() => buildUploadFrame(`/${"a".repeat(4095)}`, ascii("x")), /path length/);
  assert.throws(
    () => buildUploadFrame("/tmp/big", { byteLength: MAX_UPLOAD_BYTES + 1 }),
    /limit/,
  );
});

test("pcapng without keys has SHB, IDB and padded EPBs", () => {
  const buffer = encodePcapng(
    [
      { tsUs: 1, data: new Uint8Array(61) },
      { tsUs: 2, data: new Uint8Array(64) },
    ],
    [],
  );
  const { view, blocks } = parseBlocks(buffer);
  assert.deepEqual(
    blocks.map((b) => b.type),
    [0x0a0d0d0a, 0x01, 0x06, 0x06],
  );
  assert.equal(view.getUint32(8, true), 0x1a2b3c4d);
  assert.equal(blocks[2].len, 32 + 64, "61 bytes pad to 64");
  assert.equal(view.getUint32(blocks[2].offset + 20, true), 61, "captured length unpadded");
  assert.equal(blocks[3].len, 32 + 64);
});

test("pcapng embeds a TLS secrets block when keys are present", () => {
  const line = "SYNTHETIC_TEST_MARKER 00 11";
  const buffer = encodePcapng([], [line]);
  const { view, blocks } = parseBlocks(buffer);
  const dsb = blocks.find((b) => b.type === 0x0a);
  assert.ok(dsb);
  assert.equal(view.getUint32(dsb.offset + 8, true), 0x544c534b);
  const secretLen = view.getUint32(dsb.offset + 12, true);
  assert.equal(secretLen, line.length + 1);
  const text = new TextDecoder().decode(new Uint8Array(buffer, dsb.offset + 16, secretLen));
  assert.equal(text, `${line}\n`);
});

test("pcapng splits timestamps above 2^32 microseconds", () => {
  const tsUs = 2 ** 32 + 5;
  const buffer = encodePcapng([{ tsUs, data: new Uint8Array(14) }], []);
  const { view, blocks } = parseBlocks(buffer);
  const epb = blocks.find((b) => b.type === 0x06);
  assert.equal(view.getUint32(epb.offset + 12, true), 1, "high word");
  assert.equal(view.getUint32(epb.offset + 16, true), 5, "low word");
});
