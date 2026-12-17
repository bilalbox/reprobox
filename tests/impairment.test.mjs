import assert from "node:assert/strict";
import test from "node:test";
import { ethernetPayloadLength, evaluateTraversal } from "../src/lib/link-policy.ts";
import { BROADCAST, ethFrame, mac, openSwitch, recipients } from "./fixtures/switch.mjs";

const DEFAULTS = { linkUp: true, latencyMs: 0, jitterMs: 0, dropPct: 0, mtuClamp: 0 };

function sequence(values) {
  const calls = { count: 0 };
  const fn = () => {
    const v = values[calls.count % values.length];
    calls.count++;
    return v;
  };
  return { fn, calls };
}

// --- Pure policy -------------------------------------------------------------

test("payload length subtracts 14 untagged and 18 tagged; truncated tag rejected", () => {
  assert.equal(ethernetPayloadLength(ethFrame({ dst: BROADCAST, src: mac(1), payload: new Uint8Array(1500) })), 1500);
  assert.equal(
    ethernetPayloadLength(ethFrame({ dst: BROADCAST, src: mac(1), vlanId: 5, payload: new Uint8Array(1500) })),
    1500,
  );
  const truncated = new Uint8Array(16);
  truncated[12] = 0x81;
  truncated[13] = 0x00;
  assert.equal(ethernetPayloadLength(truncated), null);
  assert.equal(ethernetPayloadLength(new Uint8Array(13)), null);
});

test("MTU boundary is exact", () => {
  const r = sequence([0]);
  const cfg = { ...DEFAULTS, mtuClamp: 1500 };
  assert.equal(evaluateTraversal(cfg, 1500, r.fn).admitted, true);
  assert.deepEqual(evaluateTraversal(cfg, 1501, r.fn), { admitted: false, reason: "mtu" });
  assert.equal(evaluateTraversal({ ...DEFAULTS, mtuClamp: 0 }, 9000, r.fn).admitted, true, "zero clamp disables");
  assert.equal(evaluateTraversal({ ...DEFAULTS, mtuClamp: 1200 }, 1200, r.fn).admitted, true);
  assert.equal(evaluateTraversal({ ...DEFAULTS, mtuClamp: 1200 }, 1201, r.fn).admitted, false);
});

test("0% loss and 0 jitter make no random draws", () => {
  const r = sequence([0.5]);
  assert.deepEqual(evaluateTraversal({ ...DEFAULTS, latencyMs: 7 }, 100, r.fn), { admitted: true, delayMs: 7 });
  assert.equal(r.calls.count, 0);
});

test("loss draws once; jitter draws once and stays positive", () => {
  const r = sequence([0.75, 0.5]); // 75 >= 50 → kept; jitter 0.5 * 4
  assert.deepEqual(evaluateTraversal({ ...DEFAULTS, dropPct: 50, latencyMs: 10, jitterMs: 4 }, 100, r.fn), {
    admitted: true,
    delayMs: 12,
  });
  assert.equal(r.calls.count, 2);
  // 0.25 * 100 < 30 → drop
  assert.deepEqual(evaluateTraversal({ ...DEFAULTS, dropPct: 30 }, 100, sequence([0.25]).fn), {
    admitted: false,
    reason: "loss",
  });
});

test("down link and MTU are checked before any loss draw", () => {
  const r = sequence([0]);
  assert.deepEqual(evaluateTraversal({ ...DEFAULTS, linkUp: false, dropPct: 100 }, 100, r.fn), {
    admitted: false,
    reason: "down",
  });
  assert.deepEqual(evaluateTraversal({ ...DEFAULTS, mtuClamp: 10, dropPct: 100 }, 100, r.fn), {
    admitted: false,
    reason: "mtu",
  });
  assert.equal(r.calls.count, 0);
});

// --- Worker traversal --------------------------------------------------------

function link(sw, portId, vlanId, edgeId, config) {
  sw.request({ type: "set-impairment", portId, vlanId, edgeId, config: { ...DEFAULTS, ...config } });
}

async function directLink(t, config) {
  const sw = await openSwitch(t);
  sw.attach("a", { linkUp: false });
  sw.attach("b", { linkUp: false });
  link(sw, "a", 1, "direct", config);
  link(sw, "b", 1, "direct", config);
  return sw;
}

/** a –(e-a)– switch –(e-b)– b, plus c on the same switch VLAN. */
async function switched(t, aCfg, bCfg, cCfg = {}) {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c"]) sw.attach(p, { linkUp: false });
  link(sw, "a", 3, "e-a", aCfg);
  link(sw, "b", 3, "e-b", bCfg);
  link(sw, "c", 3, "e-c", cCfg);
  return sw;
}

const bcast = (n, vlanId) => ethFrame({ dst: BROADCAST, src: mac(n), vlanId });

test("direct 50% loss: alternating draws deliver exactly two of four, one draw each", async (t) => {
  const sw = await directLink(t, { dropPct: 50 });
  const r = sequence([0.25, 0.75]);
  t.mock.method(Math, "random", r.fn);
  for (let i = 0; i < 4; i++) sw.inject("a", bcast(1));
  assert.equal(r.calls.count, 4, "one loss draw per traversal");
  assert.deepEqual(recipients(sw), ["b", "b"]);
});

test("direct loss applies once in the reverse direction too", async (t) => {
  const sw = await directLink(t, { dropPct: 50 });
  const r = sequence([0.75]);
  t.mock.method(Math, "random", r.fn);
  sw.inject("b", bcast(2));
  assert.equal(r.calls.count, 1);
  assert.deepEqual(recipients(sw), ["a"]);
});

test("direct 100% loss drops everything", async (t) => {
  const sw = await directLink(t, { dropPct: 100 });
  for (let i = 0; i < 3; i++) sw.inject("a", bcast(1));
  assert.deepEqual(recipients(sw), []);
});

test("two switched edges each draw and can each drop", async (t) => {
  const sw = await switched(t, { dropPct: 50 }, { dropPct: 50 });
  // Unicast a→b once b's MAC is known, so only one destination edge.
  const random = t.mock.method(Math, "random", () => 0.99); // learning frame always passes
  sw.inject("b", bcast(2, 3));
  sw.delivered.length = 0;
  const r = sequence([0.75, 0.25]); // source passes, destination drops
  random.mock.mockImplementation(r.fn);
  sw.inject("a", ethFrame({ dst: mac(2), src: mac(1), vlanId: 3 }));
  assert.equal(r.calls.count, 2, "one draw per distinct edge");
  assert.deepEqual(recipients(sw), []);
  random.mock.mockImplementation(sequence([0.25]).fn); // source drops
  sw.inject("a", ethFrame({ dst: mac(2), src: mac(1), vlanId: 3 }));
  assert.deepEqual(recipients(sw), []);
});

test("multicast flood reuses one source draw and draws once per destination edge", async (t) => {
  const sw = await switched(t, { dropPct: 50 }, { dropPct: 50 }, { dropPct: 50 });
  const r = sequence([0.75, 0.75, 0.25]); // source ok, b ok, c dropped
  t.mock.method(Math, "random", r.fn);
  sw.inject("a", ethFrame({ dst: [0x01, 0x00, 0x5e, 0, 0, 1], src: mac(1), vlanId: 3 }));
  assert.equal(r.calls.count, 3);
  assert.deepEqual(recipients(sw), ["b"]);
});

test("source down: nothing is captured or delivered; destination down: captured, not delivered", async (t) => {
  const down = await directLink(t, { linkUp: false });
  down.inject("a", bcast(1));
  down.flush();
  assert.deepEqual(recipients(down), []);
  assert.equal(down.events.length, 0);

  const sw = await switched(t, {}, { linkUp: false }, { linkUp: false });
  sw.inject("a", bcast(1, 3));
  sw.flush();
  assert.deepEqual(recipients(sw), []);
  assert.equal(sw.events[0].packets.length, 1, "captured after source admission");
});

test("capture point is after source admission and before destination loss", async (t) => {
  const sw = await switched(t, {}, { dropPct: 100 }, { dropPct: 100 });
  sw.inject("a", bcast(1, 3));
  sw.flush();
  assert.equal(sw.events[0].packets.length, 1);
  assert.deepEqual(recipients(sw), []);
});

test("tagged and untagged 1500-byte payloads pass a 1500 clamp; 1501 fails", async (t) => {
  const sw = await directLink(t, { mtuClamp: 1500 });
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1), payload: new Uint8Array(1500) }));
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1), payload: new Uint8Array(1501) }));
  assert.equal(recipients(sw).length, 1);

  const tagged = await switched(t, { mtuClamp: 1500 }, { mtuClamp: 1500 });
  tagged.inject("a", ethFrame({ dst: BROADCAST, src: mac(1), vlanId: 3, payload: new Uint8Array(1500) }));
  assert.deepEqual(recipients(tagged).sort(), ["b", "c"]);
  tagged.delivered.length = 0;
  tagged.inject("a", ethFrame({ dst: BROADCAST, src: mac(1), vlanId: 3, payload: new Uint8Array(1501) }));
  assert.deepEqual(recipients(tagged), []);
});

test("PMTUD challenge clamp: IP payloads of 1200 pass and 1201 drop", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("client", { linkUp: true, mtuClamp: 1200 });
  sw.attach("server", { linkUp: true, mtuClamp: 1200 });
  sw.inject("server", ethFrame({ dst: BROADCAST, src: mac(2), payload: new Uint8Array(1200) }));
  sw.inject("server", ethFrame({ dst: BROADCAST, src: mac(2), payload: new Uint8Array(1201) }));
  assert.deepEqual(recipients(sw), ["client"]);
});

test("truncated VLAN tag is rejected", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  const frame = new Uint8Array(16);
  frame.set(BROADCAST, 0);
  frame[12] = 0x81;
  sw.inject("a", frame);
  sw.flush();
  assert.deepEqual(recipients(sw), []);
  assert.equal(sw.events.length, 0);
});

test("delay: 20 ms direct link arrives at 20 ms; 20 + 30 ms switched edges at 50 ms", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const direct = await directLink(t, { latencyMs: 20 });
  direct.inject("a", bcast(1));
  t.mock.timers.tick(19);
  assert.deepEqual(recipients(direct), []);
  t.mock.timers.tick(1);
  assert.deepEqual(recipients(direct), ["b"]);

  const sw = await switched(t, { latencyMs: 20 }, { latencyMs: 30 }, { linkUp: false });
  sw.inject("a", bcast(1, 3));
  t.mock.timers.tick(49);
  assert.deepEqual(recipients(sw), []);
  t.mock.timers.tick(1);
  assert.deepEqual(recipients(sw), ["b"]);
});

test("delayed delivery is still invalidated when the membership is removed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await directLink(t, { latencyMs: 20 });
  sw.inject("a", bcast(1));
  sw.request({ type: "remove-link", portId: "b", vlanId: 1 });
  t.mock.timers.tick(50);
  assert.deepEqual(recipients(sw), []);
});
