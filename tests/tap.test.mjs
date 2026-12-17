import assert from "node:assert/strict";
import test from "node:test";
import { matchesTap } from "../src/lib/tap.ts";
import { BROADCAST, ethFrame, mac, openSwitch } from "./fixtures/switch.mjs";

const DEFAULTS = { linkUp: true, latencyMs: 0, jitterMs: 0, dropPct: 0, mtuClamp: 0 };

// --- Predicate ---------------------------------------------------------------

const pkt = (edgeIds, vlanId = 3) => ({ id: 1, vlanId, edgeIds });

test("no tap accepts every packet", () => {
  assert.equal(matchesTap(pkt([]), null), true);
  assert.equal(matchesTap(pkt(["x"]), null), true);
});

test("tap matches incoming and outgoing traversals of its edge on its VLAN", () => {
  const tap = { edgeId: "e-a", vlanId: 3 };
  assert.equal(matchesTap(pkt(["e-a", "e-b"]), tap), true, "outgoing from A");
  assert.equal(matchesTap(pkt(["e-b", "e-a"]), tap), true, "incoming to A");
  assert.equal(matchesTap(pkt(["e-b", "e-c"]), tap), false, "unrelated edges");
  assert.equal(matchesTap(pkt(["e-a"], 4), tap), false, "unrelated VLAN");
  assert.equal(matchesTap(pkt(["direct", "direct"], 3), { edgeId: "direct", vlanId: 3 }), true, "repeated ID");
  assert.equal(matchesTap(pkt([]), tap), false, "no edge identity never matches a tap");
});

// --- Worker annotations through the UI predicate ------------------------------

function link(sw, portId, vlanId, edgeId, config = {}) {
  sw.request({ type: "set-impairment", portId, vlanId, edgeId, config: { ...DEFAULTS, ...config } });
}

/** A, B, C each attached to one switch on VLAN 3 via their own edge. */
async function star(t, cfg = {}) {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c"]) sw.attach(p, { linkUp: false });
  link(sw, "a", 3, "e-a", cfg.a);
  link(sw, "b", 3, "e-b", cfg.b);
  link(sw, "c", 3, "e-c", cfg.c);
  return sw;
}

function summaries(sw) {
  sw.flush();
  return sw.events.filter((e) => e.type === "packets").flatMap((e) => e.packets);
}

const tagged = (dst, srcN) => ethFrame({ dst, src: mac(srcN), vlanId: 3 });

test("A–switch–B request and reply each match the A tap once", async (t) => {
  const sw = await star(t);
  sw.inject("a", tagged(BROADCAST, 0xa)); // request (flood)
  sw.inject("b", tagged(mac(0xa), 0xb)); // reply (learned unicast to A)
  const all = summaries(sw);
  const tapA = { edgeId: "e-a", vlanId: 3 };
  const seen = all.filter((p) => matchesTap(p, tapA));
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.map((p) => p.srcPortId), ["a", "b"], "both directions visible");
  assert.equal(new Set(all.map((p) => p.id)).size, all.length, "no duplicated packet ID");
});

test("learned B–C unicast is excluded from the A tap; broadcast is visible once", async (t) => {
  const sw = await star(t);
  sw.inject("b", tagged(BROADCAST, 0xb));
  sw.inject("c", tagged(BROADCAST, 0xc));
  sw.inject("b", tagged(mac(0xc), 0xb)); // learned unicast B→C
  const all = summaries(sw);
  const tapA = { edgeId: "e-a", vlanId: 3 };
  const seen = all.filter((p) => matchesTap(p, tapA));
  assert.deepEqual(seen.map((p) => p.id), [1, 2], "only the two broadcasts that reached A");
});

test("a frame dropped on egress stays visible at its source edge only", async (t) => {
  const sw = await star(t, { b: { dropPct: 100 }, c: { linkUp: false } });
  sw.inject("a", tagged(BROADCAST, 0xa));
  const [p] = summaries(sw);
  assert.deepEqual(p.edgeIds, ["e-a"]);
  assert.equal(matchesTap(p, { edgeId: "e-b", vlanId: 3 }), false);
});

test("delayed admission is recorded at admission time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sw = await star(t, { b: { latencyMs: 40 }, c: { linkUp: false } });
  sw.inject("a", tagged(BROADCAST, 0xa));
  const [p] = summaries(sw);
  assert.deepEqual(p.edgeIds, ["e-a", "e-b"]);
});

test("direct link: one ID, both directions match", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a", { linkUp: false });
  sw.attach("b", { linkUp: false });
  link(sw, "a", 1, "direct");
  link(sw, "b", 1, "direct");
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.inject("b", ethFrame({ dst: mac(1), src: mac(2) }));
  const all = summaries(sw);
  assert.deepEqual(all.map((p) => p.edgeIds), [["direct"], ["direct"]], "deduplicated at both ends");
  assert.equal(all.filter((p) => matchesTap(p, { edgeId: "direct", vlanId: 1 })).length, 2);
});

test("a new edge reusing a VLAN does not inherit history", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a", { linkUp: false });
  sw.attach("b", { linkUp: false });
  link(sw, "a", 1, "old");
  link(sw, "b", 1, "old");
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.request({ type: "remove-link", portId: "a", vlanId: 1 });
  sw.request({ type: "remove-link", portId: "b", vlanId: 1 });
  link(sw, "a", 1, "new");
  link(sw, "b", 1, "new");
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  const all = summaries(sw);
  const seen = all.filter((p) => matchesTap(p, { edgeId: "new", vlanId: 1 }));
  assert.deepEqual(seen.map((p) => p.id), [2]);
  assert.deepEqual(all[0].edgeIds, ["old"], "history keeps its original label");
});

test("challenge default ports carry no edge IDs", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("client");
  sw.attach("server");
  sw.inject("client", ethFrame({ dst: BROADCAST, src: mac(1) }));
  const [p] = summaries(sw);
  assert.deepEqual(p.edgeIds, []);
});
