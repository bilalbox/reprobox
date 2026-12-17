import assert from "node:assert/strict";
import test from "node:test";
import { BROADCAST, ethFrame, mac, openSwitch, recipients } from "./fixtures/switch.mjs";

function epbCount(buffer) {
  const view = new DataView(buffer);
  let offset = 0;
  let count = 0;
  while (offset < buffer.byteLength) {
    const type = view.getUint32(offset, true);
    const len = view.getUint32(offset + 4, true);
    if (type === 0x06) count++;
    offset += len;
  }
  return count;
}

test("floods a broadcast to every other up port and skips a down port", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  sw.attach("c", { linkUp: false });

  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));

  assert.deepEqual(recipients(sw), ["b"]);
});

test("a frame from a down port is not forwarded or captured", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a", { linkUp: false });
  sw.attach("b");

  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.flush();

  assert.deepEqual(recipients(sw), []);
  assert.deepEqual(sw.events, []);
});

test("learns the replying MAC and then forwards unicast only to it", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  sw.attach("c");

  // Unknown unicast floods
  sw.inject("a", ethFrame({ dst: mac(2), src: mac(1) }));
  assert.deepEqual(recipients(sw), ["b", "c"]);

  // Reply teaches the switch where mac(2) lives; dst mac(1) was learned already.
  sw.delivered.length = 0;
  sw.inject("b", ethFrame({ dst: mac(1), src: mac(2) }));
  assert.deepEqual(recipients(sw), ["a"]);

  sw.delivered.length = 0;
  sw.inject("a", ethFrame({ dst: mac(2), src: mac(1) }));
  assert.deepEqual(recipients(sw), ["b"]);
});

test("delivered bytes match the injected frame", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  const payload = Uint8Array.from({ length: 46 }, (_, i) => i);
  const frame = ethFrame({ dst: BROADCAST, src: mac(1), payload });
  sw.inject("a", frame);
  assert.equal(sw.delivered.length, 1);
  assert.deepEqual(sw.delivered[0].frame, frame);
});

test("flush emits packet summaries in order and then stays quiet", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.inject("b", ethFrame({ dst: mac(1), src: mac(2) }));
  sw.flush();
  sw.flush();

  assert.equal(sw.events.length, 1);
  const [event] = sw.events;
  assert.equal(event.type, "packets");
  assert.deepEqual(
    event.packets.map((p) => [p.id, p.srcPortId]),
    [
      [1, "a"],
      [2, "b"],
    ],
  );
  assert.equal(event.keylogCount, 0);
});

test("clear resets packets, then export contains only new frames", async (t) => {
  const sw = await openSwitch(t);
  sw.attach("a");
  sw.attach("b");
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));
  sw.inject("a", ethFrame({ dst: BROADCAST, src: mac(1) }));

  sw.request({ type: "clear-capture" });
  assert.deepEqual(sw.events.at(-1), { type: "capture-cleared" });

  sw.inject("b", ethFrame({ dst: BROADCAST, src: mac(2) }));
  sw.flush();
  const packets = sw.events.find((e) => e.type === "packets");
  assert.deepEqual(
    packets.packets.map((p) => p.id),
    [1],
    "packet ids restart after clear",
  );

  sw.request({ type: "export-pcapng" });
  const exported = sw.events.at(-1);
  assert.equal(exported.type, "pcapng-ready");
  assert.equal(exported.packetCount, 1);
  assert.equal(epbCount(exported.buffer), 1);
});
