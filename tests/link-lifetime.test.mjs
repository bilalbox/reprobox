import assert from "node:assert/strict";
import test from "node:test";
import { BROADCAST, ethFrame, mac, openSwitch, recipients } from "./fixtures/switch.mjs";

const DEFAULTS = { linkUp: true, latencyMs: 0, jitterMs: 0, dropPct: 0, mtuClamp: 0 };

/** Sandbox-style membership: a down base port plus an explicit VLAN override. */
function link(sw, portId, vlanId, edgeId, config = DEFAULTS) {
  sw.request({ type: "set-impairment", portId, vlanId, edgeId, config });
}

function unlink(sw, portId, vlanId) {
  sw.request({ type: "remove-link", portId, vlanId });
}

function bcast(srcN, vlanId) {
  return ethFrame({ dst: BROADCAST, src: mac(srcN), vlanId: vlanId === 1 ? undefined : vlanId });
}

async function directPair(t, vlanId = 1) {
  const sw = await openSwitch(t);
  sw.attach("a", { linkUp: false });
  sw.attach("b", { linkUp: false });
  link(sw, "a", vlanId, "e1");
  link(sw, "b", vlanId, "e1");
  return sw;
}

for (const [field, value, frame] of [
  ["dropPct", 100, () => bcast(1, 1)],
  ["mtuClamp", 100, () => ethFrame({ dst: BROADCAST, src: mac(1), payload: new Uint8Array(200) })],
  ["linkUp", false, () => bcast(1, 1)],
]) {
  test(`recreating a removed link restores defaults (${field})`, async (t) => {
    const sw = await directPair(t);
    link(sw, "a", 1, "e1", { [field]: value });
    link(sw, "b", 1, "e1", { [field]: value });
    sw.inject("a", frame());
    assert.deepEqual(recipients(sw), [], `impairment ${field} is active before removal`);

    unlink(sw, "a", 1);
    unlink(sw, "b", 1);
    // A new wire on the same ports and VLAN, enabled with a partial patch.
    link(sw, "a", 1, "e2", { linkUp: true });
    link(sw, "b", 1, "e2", { linkUp: true });
    sw.inject("a", frame());
    assert.deepEqual(recipients(sw), ["b"], "recreated link delivers with defaults");
  });
}

test("recreating a removed link restores default latency and jitter", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await directPair(t);
  link(sw, "a", 1, "e1", { latencyMs: 200, jitterMs: 50 });
  link(sw, "b", 1, "e1", { latencyMs: 200, jitterMs: 50 });
  unlink(sw, "a", 1);
  unlink(sw, "b", 1);
  link(sw, "a", 1, "e2", { linkUp: true });
  link(sw, "b", 1, "e2", { linkUp: true });
  sw.inject("a", bcast(1, 1));
  assert.deepEqual(recipients(sw), ["b"], "delivered immediately, no stale delay");
});

test("a temporary outage keeps the configured impairment", async (t) => {
  const sw = await directPair(t);
  link(sw, "a", 1, "e1", { dropPct: 100 });
  link(sw, "b", 1, "e1", { dropPct: 100 });
  link(sw, "a", 1, "e1", { linkUp: false });
  link(sw, "a", 1, "e1", { linkUp: true });
  sw.inject("a", bcast(1, 1));
  assert.deepEqual(recipients(sw), [], "100% loss survives down/up");
});

test("removing one VLAN leaves another membership on the same port intact", async (t) => {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c"]) sw.attach(p, { linkUp: false });
  link(sw, "a", 1, "e1");
  link(sw, "b", 1, "e1");
  link(sw, "a", 2, "e2");
  link(sw, "c", 2, "e2");
  unlink(sw, "a", 1);
  sw.inject("a", bcast(1, 2));
  assert.deepEqual(recipients(sw), ["c"], "VLAN 2 still works from a");
  sw.delivered.length = 0;
  sw.inject("a", bcast(1, 1));
  assert.deepEqual(recipients(sw), [], "VLAN 1 removed from a falls back to the down base port");
});

test("repeated removal is harmless", async (t) => {
  const sw = await directPair(t);
  unlink(sw, "a", 1);
  unlink(sw, "a", 1);
  unlink(sw, "b", 1);
  link(sw, "a", 1, "e2");
  link(sw, "b", 1, "e2");
  sw.inject("b", bcast(2, 1));
  assert.deepEqual(recipients(sw), ["a"]);
});

test("removing a link forgets MACs learned on it", async (t) => {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "e"]) sw.attach(p, { linkUp: false });
  link(sw, "a", 2, "sw-a");
  link(sw, "b", 2, "sw-b");
  sw.inject("b", bcast(0xbb, 2)); // learn mac(0xbb) on b, VLAN 2
  unlink(sw, "b", 2);
  link(sw, "e", 2, "sw-e");
  sw.delivered.length = 0;
  sw.inject("a", ethFrame({ dst: mac(0xbb), src: mac(0xaa), vlanId: 2 }));
  assert.deepEqual(recipients(sw), ["e"], "unicast floods instead of chasing the removed member");
});

test("detaching a port forgets MACs learned on it", async (t) => {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c"]) sw.attach(p);
  sw.inject("b", bcast(0xbb, 1));
  sw.request({ type: "detach-port", portId: "b" });
  sw.attach("d");
  sw.delivered.length = 0;
  sw.inject("a", ethFrame({ dst: mac(0xbb), src: mac(0xaa) }));
  assert.deepEqual(recipients(sw).sort(), ["c", "d"], "not black-holed toward the detached port");
});

test("delayed frames from a removed link never arrive on its replacement", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c", "d"]) sw.attach(p, { linkUp: false });
  link(sw, "a", 1, "e1", { ...DEFAULTS, latencyMs: 50 });
  link(sw, "b", 1, "e1", { ...DEFAULTS, latencyMs: 50 });
  // Unrelated link with its own delay keeps flowing.
  link(sw, "c", 2, "e2", { ...DEFAULTS, latencyMs: 50 });
  link(sw, "d", 2, "e2", { ...DEFAULTS, latencyMs: 50 });

  sw.inject("a", bcast(1, 1));
  sw.inject("c", bcast(3, 2));
  assert.deepEqual(recipients(sw), []);

  unlink(sw, "a", 1);
  unlink(sw, "b", 1);
  link(sw, "a", 1, "e3");
  link(sw, "b", 1, "e3");

  t.mock.timers.tick(100);
  assert.deepEqual(recipients(sw), ["d"], "only the unrelated delayed frame arrives");

  sw.delivered.length = 0;
  sw.inject("a", bcast(1, 1));
  assert.deepEqual(recipients(sw), ["b"], "new link carries new traffic");
});

test("delayed frames toward a detached and reattached port are dropped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await openSwitch(t);
  sw.attach("a", { latencyMs: 30 });
  sw.attach("b", { latencyMs: 30 });
  sw.inject("a", bcast(1, 1));
  sw.request({ type: "detach-port", portId: "b" });
  sw.attach("b");
  t.mock.timers.tick(100);
  assert.deepEqual(recipients(sw), []);
});
