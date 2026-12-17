import assert from "node:assert/strict";
import test from "node:test";
import {
  allocateHost,
  allocateSegmentVlan,
  ifaceForVlan,
  planDirectLink,
  planSwitchMember,
  planSwitchVlan,
} from "../src/flex/segments.ts";
import { BROADCAST, ethFrame, mac, openSwitch, recipients } from "./fixtures/switch.mjs";

/** Minimal in-memory topology driven only through the pure planners. */
function topology() {
  const state = { switches: new Map(), edges: new Map(), interfaces: {} };
  const snapshot = () => ({
    switchVlans: [...state.switches.values()],
    edgeVlans: [...state.edges.values()].map((e) => e.vlanId),
    interfaces: state.interfaces,
  });
  const addAssignment = (nodeId, a, edgeId) => {
    state.interfaces[nodeId] = [...(state.interfaces[nodeId] ?? []), { ...a, edgeId }];
  };
  let edgeSeq = 0;
  return {
    state,
    addSwitch(id) {
      const r = planSwitchVlan(snapshot());
      assert.ok(r.ok, r.error);
      state.switches.set(id, r.value);
      return r.value;
    },
    direct(a, b) {
      const r = planDirectLink(snapshot(), a, b);
      assert.ok(r.ok, r.error);
      const edgeId = `e${++edgeSeq}`;
      for (const m of r.value.members) addAssignment(m.nodeId, m.assignment, edgeId);
      state.edges.set(edgeId, { vlanId: r.value.vlanId, members: r.value.members });
      return { edgeId, ...r.value };
    },
    join(switchId, vm) {
      const vlanId = state.switches.get(switchId);
      const r = planSwitchMember(snapshot(), vlanId, vm);
      assert.ok(r.ok, r.error);
      const edgeId = `e${++edgeSeq}`;
      addAssignment(vm, r.value.assignment, edgeId);
      state.edges.set(edgeId, { vlanId, members: [r.value] });
      return { edgeId, vlanId, member: r.value };
    },
    removeEdge(edgeId) {
      state.edges.delete(edgeId);
      for (const id of Object.keys(state.interfaces)) {
        state.interfaces[id] = state.interfaces[id].filter((a) => a.edgeId !== edgeId);
      }
    },
    removeSwitch(id) {
      state.switches.delete(id);
    },
    allAssignments() {
      return Object.entries(state.interfaces).flatMap(([nodeId, list]) => list.map((a) => ({ nodeId, ...a })));
    },
    snapshot,
  };
}

function assertWellFormed(topo) {
  const all = topo.allAssignments();
  for (const a of all) {
    const [, , third, fourth] = a.ip.split("/")[0].split(".").map(Number);
    assert.equal(third, a.vlanId, "third octet is the VLAN");
    assert.ok(third >= 1 && third <= 254, `invalid third octet ${third}`);
    assert.ok(fourth >= 1 && fourth <= 250, `invalid host octet ${fourth}`);
    assert.equal(a.iface, ifaceForVlan(a.vlanId));
  }
  const perNode = new Map();
  for (const a of all) {
    const set = perNode.get(a.nodeId) ?? new Set();
    assert.ok(!set.has(a.iface), `duplicate interface ${a.iface} on ${a.nodeId}`);
    set.add(a.iface);
    perNode.set(a.nodeId, set);
  }
  const ips = all.map((a) => a.ip);
  assert.equal(new Set(ips).size, ips.length, "duplicate address");
  const directVlans = [...topo.state.edges.values()].filter((e) => e.members.length === 2).map((e) => e.vlanId);
  const switchVlans = [...topo.state.switches.values()];
  const segmentIds = [...directVlans, ...switchVlans];
  assert.equal(new Set(segmentIds).size, segmentIds.length, "repeated segment ID");
}

test("two direct pairs get distinct segments; first keeps untagged VLAN 1", () => {
  const topo = topology();
  const ab = topo.direct("node-1", "node-2");
  const cd = topo.direct("node-3", "node-4");
  assert.equal(ab.vlanId, 1);
  assert.equal(cd.vlanId, 2);
  assert.deepEqual(ab.members.map((m) => m.assignment.iface), ["eth0", "eth0"]);
  assert.deepEqual(cd.members.map((m) => m.assignment.iface), ["eth0.2", "eth0.2"], "tagged even as first NIC assignment");
  assertWellFormed(topo);
});

test("switch with two members shares its VLAN; empty switches reserve IDs", () => {
  const topo = topology();
  const v1 = topo.addSwitch("sw-1");
  const v2 = topo.addSwitch("sw-2");
  assert.deepEqual([v1, v2], [1, 2]);
  const e = topo.join("sw-2", "node-5");
  const f = topo.join("sw-2", "node-6");
  assert.equal(e.vlanId, 2);
  assert.equal(f.vlanId, 2);
  const direct = topo.direct("node-1", "node-2");
  assert.equal(direct.vlanId, 3, "empty sw-1 still reserves VLAN 1");
  assertWellFormed(topo);
});

test("creation order does not matter: switch first, then direct links", () => {
  const topo = topology();
  topo.addSwitch("sw-1");
  topo.join("sw-1", "node-5");
  const ab = topo.direct("node-1", "node-2");
  const cd = topo.direct("node-3", "node-4");
  assert.deepEqual([ab.vlanId, cd.vlanId], [2, 3]);
  assertWellFormed(topo);
});

test("a second link from B stays distinct in tag and address", () => {
  const topo = topology();
  topo.direct("node-1", "node-2");
  const be = topo.direct("node-2", "node-5");
  assert.equal(be.vlanId, 2);
  const b = topo.state.interfaces["node-2"];
  assert.deepEqual(b.map((a) => a.iface), ["eth0", "eth0.2"]);
  assert.deepEqual(b.map((a) => a.ip), ["10.0.1.2/24", "10.0.2.2/24"]);
  assertWellFormed(topo);
});

test("released IDs are reused lowest-first", () => {
  const topo = topology();
  const ab = topo.direct("node-1", "node-2");
  topo.direct("node-3", "node-4");
  topo.removeEdge(ab.edgeId);
  const ef = topo.direct("node-5", "node-6");
  assert.equal(ef.vlanId, 1);
  topo.addSwitch("sw-1");
  topo.removeSwitch("sw-1");
  assert.equal(topo.addSwitch("sw-2"), 3);
  assertWellFormed(topo);
});

test("exhaustion is reported, never wrapped", () => {
  const reserved = new Set(Array.from({ length: 254 }, (_, i) => i + 1));
  const r = allocateSegmentVlan(reserved);
  assert.equal(r.ok, false);
  assert.match(r.error, /254/);
  const snapshot = { switchVlans: [...reserved], edgeVlans: [], interfaces: {} };
  assert.equal(planSwitchVlan(snapshot).ok, false);
  assert.equal(planDirectLink(snapshot, "node-1", "node-2").ok, false);
});

test("host addresses avoid collisions within a segment", () => {
  assert.deepEqual(allocateHost(5, new Set([5, 6])), { ok: true, value: 7 });
  assert.deepEqual(allocateHost(250, new Set([250])), { ok: true, value: 1 });
  assert.equal(allocateHost(1, new Set(Array.from({ length: 250 }, (_, i) => i + 1))).ok, false);
  const topo = topology();
  topo.addSwitch("sw-1");
  const a = topo.join("sw-1", "node-1");
  const b = topo.join("sw-1", "node-251"); // same preferred host as node-1
  assert.notEqual(a.member.assignment.ip, b.member.assignment.ip);
  assertWellFormed(topo);
});

// --- Worker isolation using real allocation results ---------------------------

async function sandboxSwitch(t, topo) {
  const sw = await openSwitch(t);
  const nodes = new Set(topo.allAssignments().map((a) => a.nodeId));
  for (const id of nodes) sw.attach(id, { linkUp: false });
  for (const [edgeId, edge] of topo.state.edges) {
    for (const m of edge.members) {
      sw.request({ type: "set-impairment", portId: m.nodeId, vlanId: edge.vlanId, edgeId, config: { linkUp: true } });
    }
  }
  return sw;
}

function frameFor(topo, nodeId, vlanId, dst, srcMacN) {
  const tagged = ifaceForVlan(vlanId) !== "eth0";
  return ethFrame({ dst, src: mac(srcMacN), vlanId: tagged ? vlanId : undefined });
}

test("A–B, C–D and E–switch–F stay isolated on one switch worker", async (t) => {
  const topo = topology();
  const ab = topo.direct("A", "B");
  const cd = topo.direct("C", "D");
  topo.addSwitch("sw");
  topo.join("sw", "E");
  topo.join("sw", "F");
  const swVlan = topo.state.switches.get("sw");
  const sw = await sandboxSwitch(t, topo);

  const send = (from, vlanId, dst, srcN) => {
    sw.delivered.length = 0;
    sw.inject(from, frameFor(topo, from, vlanId, dst, srcN));
    return recipients(sw).sort();
  };

  assert.deepEqual(send("A", ab.vlanId, BROADCAST, 0xa), ["B"], "broadcast A");
  assert.deepEqual(send("C", cd.vlanId, BROADCAST, 0xc), ["D"], "broadcast C");
  assert.deepEqual(send("E", swVlan, BROADCAST, 0xe), ["F"], "broadcast E");
  const multicast = [0x01, 0x00, 0x5e, 0x00, 0x00, 0x01];
  assert.deepEqual(send("D", cd.vlanId, multicast, 0xd), ["C"], "multicast D");
  assert.deepEqual(send("B", ab.vlanId, mac(0x77), 0xb), ["A"], "unknown unicast B");
  // Learned unicast: A's MAC was learned on VLAN 1 only.
  assert.deepEqual(send("B", ab.vlanId, mac(0xa), 0xb), ["A"], "learned unicast within VLAN");
  assert.deepEqual(send("C", cd.vlanId, mac(0xa), 0xc), ["D"], "learned MAC on another VLAN cannot pull traffic across");
  // Untagged frames from a tagged-only member are not admitted.
  assert.deepEqual(send("C", 1, BROADCAST, 0xc), [], "C is not a VLAN 1 member");
});

test("switch created first gives the same isolation", async (t) => {
  const topo = topology();
  topo.addSwitch("sw");
  topo.join("sw", "E");
  topo.join("sw", "F");
  const ab = topo.direct("A", "B");
  const sw = await sandboxSwitch(t, topo);
  sw.inject("A", frameFor(topo, "A", ab.vlanId, BROADCAST, 0xa));
  assert.deepEqual(recipients(sw), ["B"]);
  sw.delivered.length = 0;
  sw.inject("E", frameFor(topo, "E", 1, BROADCAST, 0xe));
  assert.deepEqual(recipients(sw).sort(), ["F"]);
});

test("challenge regression: two untagged default ports still talk", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("client", { linkUp: true });
  sw.attach("server", { linkUp: true, mtuClamp: 1200 });
  sw.inject("client", ethFrame({ dst: BROADCAST, src: mac(1) }));
  assert.deepEqual(recipients(sw), ["server"]);
  sw.delivered.length = 0;
  sw.inject("server", ethFrame({ dst: mac(1), src: mac(2) }));
  assert.deepEqual(recipients(sw), ["client"]);
});
