import assert from "node:assert/strict";
import test from "node:test";
import { BROADCAST, ethFrame, mac, openSwitch } from "./fixtures/switch.mjs";

// Synthetic markers only; these cannot represent real key material.
const OLD = "CLIENT_RANDOM SYNTHETIC_OLD_MARKER 00";
const NEW = "CLIENT_RANDOM SYNTHETIC_NEW_MARKER 11";

function parse(buffer) {
  const view = new DataView(buffer);
  const blocks = [];
  let offset = 0;
  while (offset < buffer.byteLength) {
    const type = view.getUint32(offset, true);
    const len = view.getUint32(offset + 4, true);
    blocks.push({ type, offset, len });
    offset += len;
  }
  const dsb = blocks.find((b) => b.type === 0x0a);
  let secrets = "";
  if (dsb) {
    const n = view.getUint32(dsb.offset + 12, true);
    secrets = new TextDecoder().decode(new Uint8Array(buffer, dsb.offset + 16, n));
  }
  return {
    types: blocks.map((b) => b.type),
    packets: blocks.filter((b) => b.type === 0x06).length,
    keyLines: secrets.split("\n").filter(Boolean),
  };
}

function exportCapture(sw) {
  sw.request({ type: "export-pcapng" });
  const ev = sw.events.at(-1);
  assert.equal(ev.type, "pcapng-ready");
  return { ...parse(ev.buffer), packetCount: ev.packetCount, keylogCount: ev.keylogCount };
}

function lastPacketsEvent(sw) {
  return sw.events.filter((e) => e.type === "packets").at(-1);
}

test("duplicate key lines collapse to one before clear", async (t) => {
  const sw = await openSwitch(t);
  sw.request({ type: "add-keylog", lines: [OLD, `  ${OLD}  `, "# comment", ""] });
  const out = exportCapture(sw);
  assert.equal(out.keylogCount, 1);
  assert.deepEqual(out.keyLines, [OLD]);
});

test("clear drops keys: empty export has no secrets block", async (t) => {
  const sw = await openSwitch(t);
  sw.request({ type: "add-keylog", lines: [OLD] });
  sw.request({ type: "clear-capture" });
  const out = exportCapture(sw);
  assert.equal(out.keylogCount, 0, "stale key count after clear");
  assert.ok(!out.types.includes(0x0a), "secrets block survived clear");
  assert.equal(out.packets, 0);
});

test("clear twice and key-only capture stay empty", async (t) => {
  const sw = await openSwitch(t);
  sw.request({ type: "clear-capture" });
  sw.request({ type: "add-keylog", lines: [OLD] });
  sw.request({ type: "clear-capture" });
  sw.request({ type: "clear-capture" });
  const out = exportCapture(sw);
  assert.equal(out.keylogCount, 0);
  assert.deepEqual(out.keyLines, []);
});

test("queued summaries before clear are dropped; new frames and keys after clear survive", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  sw.request({ type: "add-keylog", lines: [OLD] });
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.request({ type: "clear-capture" });

  sw.inject("b", ethFrame({ dst: BROADCAST, src: mac(2) }));
  sw.request({ type: "add-keylog", lines: [NEW] });
  sw.flush();

  const packets = lastPacketsEvent(sw);
  assert.deepEqual(packets.packets.map((p) => p.srcPortId), ["b"]);
  assert.equal(packets.keylogCount, 1, "displayed count reflects only the new capture");

  const out = exportCapture(sw);
  assert.equal(out.packets, 1);
  assert.deepEqual(out.keyLines, [NEW], "only the new key is exported");
});

test("a new lab reusing a node id does not inherit old keys", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("client");
  sw.request({ type: "add-keylog", lines: [OLD] });
  // Full teardown path: detach every port, then clear.
  sw.request({ type: "detach-port", portId: "client" });
  sw.request({ type: "clear-capture" });
  sw.attach("client");
  sw.request({ type: "add-keylog", lines: [NEW] });
  const out = exportCapture(sw);
  assert.deepEqual(out.keyLines, [NEW]);
});
