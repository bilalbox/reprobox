import assert from "node:assert/strict";
import test from "node:test";
import { FLEX_NODE_TEMPLATES } from "../src/flex/types.ts";
import {
  GuestCommandQueue,
  SerialInputGate,
  buildResetCommands,
  canResetNode,
  groupBackground,
  joinShellCommands,
  renderInterfaceCommand,
  renderInterfaceRemoval,
} from "../src/flex/interfaces.ts";

const UNTAGGED = { iface: "eth0", ip: "10.0.1.3/24", vlanId: 1 };
const TAGGED = { iface: "eth0.7", ip: "10.0.7.3/24", vlanId: 7 };

test("untagged and tagged renderers are exact and idempotent", () => {
  assert.equal(renderInterfaceCommand(UNTAGGED), "ip link set eth0 up && ip addr replace 10.0.1.3/24 dev eth0");
  assert.equal(
    renderInterfaceCommand(TAGGED),
    "ip link set eth0 up && { ip link show eth0.7 >/dev/null 2>&1 || ip link add link eth0 name eth0.7 type vlan id 7; } && ip link set eth0.7 up && ip addr replace 10.0.7.3/24 dev eth0.7",
  );
  assert.doesNotMatch(renderInterfaceCommand(TAGGED), /\|\| true/, "no broad fallback");
  assert.equal(renderInterfaceRemoval(TAGGED), "ip link del eth0.7 2>/dev/null || true");
  assert.equal(renderInterfaceRemoval(UNTAGGED), "ip addr flush dev eth0 2>/dev/null || true");
});

test("reset order: hostname, then networking, then template commands", () => {
  assert.deepEqual(buildResetCommands("node-3", [], []), ["hostname node-3"]);
  assert.deepEqual(buildResetCommands("node-3", [UNTAGGED], []), ["hostname node-3", renderInterfaceCommand(UNTAGGED)]);
  assert.deepEqual(buildResetCommands("node-3", [TAGGED], []), ["hostname node-3", renderInterfaceCommand(TAGGED)]);
  assert.deepEqual(buildResetCommands("node-3", [UNTAGGED, TAGGED], ["tpl"]), [
    "hostname node-3",
    renderInterfaceCommand(UNTAGGED),
    renderInterfaceCommand(TAGGED),
    "tpl",
  ]);
});

test("removed assignments are not replayed; the latest topology wins", () => {
  const live = [UNTAGGED, TAGGED].filter((a) => a.vlanId !== 7);
  const cmds = buildResetCommands("node-3", live, []);
  assert.ok(!cmds.some((c) => c.includes("eth0.7")));
});

test("fresh wiring and replay render identical commands", () => {
  for (const a of [UNTAGGED, TAGGED]) {
    assert.ok(buildResetCommands("n", [a], []).includes(renderInterfaceCommand(a)));
  }
});

for (const tpl of FLEX_NODE_TEMPLATES.filter((t) => t.kind === "vm")) {
  test(`template ${tpl.id}: commands unchanged and last; background never joined with &&`, () => {
    const cmds = buildResetCommands("node-1", [UNTAGGED, TAGGED], tpl.initCommands);
    assert.deepEqual(cmds.slice(cmds.length - tpl.initCommands.length), tpl.initCommands);
    const line = joinShellCommands(cmds);
    assert.doesNotMatch(line, /&\s*&&|[^&]&\s+&&/, "background operator directly before &&");
    for (const c of tpl.initCommands) {
      if (c.trim().endsWith("&")) assert.ok(line.includes(`{ ${c.trim()} }`), "background command grouped");
    }
  });
}

test("groupBackground leaves foreground and && chains alone", () => {
  assert.equal(groupBackground("a && b"), "a && b");
  assert.equal(groupBackground("sleep 1 &"), "{ sleep 1 & }");
  assert.equal(joinShellCommands(["a", "", "b &", "c"]), "a && { b & } && c");
});

// --- Reset synchronization ----------------------------------------------------

function fakeNodes() {
  const status = new Map();
  const posted = [];
  const queue = new GuestCommandQueue(
    (id) => status.get(id) === "ready",
    (id, data) => posted.push([id, data]),
  );
  return { status, posted, queue };
}

test("connect and disconnect during a restore are queued and drained once, in order", () => {
  const { status, posted, queue } = fakeNodes();
  status.set("node-1", "ready");
  queue.send("node-1", "live");
  assert.deepEqual(posted, [["node-1", "live\n"]]);

  status.set("node-1", "booting"); // reset begins
  queue.send("node-1", renderInterfaceCommand(TAGGED)); // connect during restore
  queue.send("node-1", "ip link del eth0.7 2>/dev/null || true"); // disconnect during restore
  assert.equal(posted.length, 1, "nothing reaches a restoring guest");

  status.set("node-1", "ready");
  queue.drain("node-1");
  queue.drain("node-1"); // a duplicate ready event drains nothing
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[1], [
    "node-1",
    `${renderInterfaceCommand(TAGGED)} && ip link del eth0.7 2>/dev/null || true\n`,
  ]);
});

test("duplicate reset and reset during boot or upload are refused", () => {
  assert.equal(canResetNode("ready", false), true);
  assert.equal(canResetNode("booting", false), false, "reset during boot or a preceding reset");
  assert.equal(canResetNode("ready", true), false, "reset during upload");
  assert.equal(canResetNode("error", false), false);
  assert.equal(canResetNode(undefined, false), false);
});

test("a replaced worker does not receive the previous worker's queued commands", () => {
  const { status, posted, queue } = fakeNodes();
  status.set("node-1", "booting");
  queue.send("node-1", "old");
  queue.forget("node-1"); // node deleted / worker torn down
  status.set("node-1", "ready");
  queue.drain("node-1");
  assert.deepEqual(posted, []);
});

test("serial gate holds input until the bootstrap is sent, and drops a stale generation", () => {
  const sent = [];
  const send = (d) => sent.push(d);
  const gate = new SerialInputGate();
  gate.submit("typed-before-boot\n", send);
  assert.deepEqual(sent, ["typed-before-boot\n"], "open gate passes input through");

  gate.close(); // reset queued
  gate.submit("stale\n", send);
  gate.close(); // a second reset replaces the first generation
  gate.submit("queued-connect\n", send);
  send("BOOTSTRAP\n"); // the stale bootstrap timer was invalidated; only the new one runs
  gate.release(send);
  assert.deepEqual(sent, ["typed-before-boot\n", "BOOTSTRAP\n", "queued-connect\n"]);
});
