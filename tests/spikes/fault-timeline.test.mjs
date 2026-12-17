import assert from "node:assert/strict";
import test from "node:test";
import { BROADCAST, ethFrame, mac, openSwitch } from "../fixtures/switch.mjs";
import { OBSERVATION_MS, OutageRun, defineRun, validateOutage } from "./fault-timeline.mjs";

const DEFAULTS = { linkUp: true, latencyMs: 0, jitterMs: 0, dropPct: 0, mtuClamp: 0 };
const MS = 1000; // µs per ms
const T0 = 1_700_000_000_000_000; // arbitrary absolute worker time (µs)
const EVENT_KEYS = ["edgeId", "kind", "observedUs", "runId", "scheduledUs"];

/** Real switch, two direct links (A–B on VLAN 1, C–D on VLAN 2), fake µs clock. */
async function lab(t) {
  const sw = await openSwitch(t);
  for (const p of ["a", "b", "c", "d"]) sw.attach(p, { linkUp: false });
  const edges = new Map();
  let generations = 0;
  const createEdge = (edgeId, ports, vlanId, config = DEFAULTS) => {
    edges.set(edgeId, { ports, vlanId, generation: ++generations });
    for (const portId of ports) sw.request({ type: "set-impairment", portId, vlanId, edgeId, config });
    return edges.get(edgeId).generation;
  };
  const deleteEdge = (edgeId) => {
    const e = edges.get(edgeId);
    for (const portId of e.ports) sw.request({ type: "remove-link", portId, vlanId: e.vlanId });
    edges.delete(edgeId);
  };

  const clock = { now: T0, timers: new Map(), seq: 0, holdWakes: false };
  const markers = [];
  const applied = [];
  const io = {
    nowUs: () => clock.now,
    wakeAt: (atUs, fn) => {
      const id = ++clock.seq;
      clock.timers.set(id, { atUs, fn });
      return id;
    },
    cancelWake: (id) => clock.timers.delete(id),
    isLive: (edgeId, generation) => edges.get(edgeId)?.generation === generation,
    // Every endpoint in one synchronous turn: no frame can observe half a change.
    apply: (edgeId, config) => {
      const e = edges.get(edgeId);
      applied.push({ edgeId, config });
      for (const portId of e.ports) sw.request({ type: "set-impairment", portId, vlanId: e.vlanId, edgeId, config });
    },
    emit: (event) => markers.push(event),
  };
  /** Moves time forward and fires due wakes (unless held, to model a late wake). */
  const advanceTo = (us) => {
    clock.now = us;
    if (clock.holdWakes) return;
    for (const [id, timer] of [...clock.timers].sort((x, y) => x[1].atUs - y[1].atUs)) {
      if (timer.atUs <= clock.now && clock.timers.has(id)) {
        clock.timers.delete(id);
        timer.fn();
      }
    }
  };

  let frameSeq = 0;
  const send = (from, vlanId, run) => {
    run?.reconcile(); // before policy evaluation for the frame
    const id = ++frameSeq;
    const payload = new Uint8Array(46);
    new DataView(payload.buffer).setUint32(0, id);
    const before = sw.delivered.length;
    sw.inject(from, ethFrame({ dst: BROADCAST, src: mac(from.charCodeAt(0)), vlanId: vlanId === 1 ? undefined : vlanId, payload }));
    return sw.delivered.length > before;
  };
  const sendSized = (from, bytes) => {
    const before = sw.delivered.length;
    sw.inject(from, ethFrame({ dst: BROADCAST, src: mac(1), payload: new Uint8Array(bytes) }));
    return sw.delivered.length > before;
  };

  const ab = createEdge("ab", ["a", "b"], 1);
  createEdge("cd", ["c", "d"], 2);
  t.after(() => assert.equal(clock.timers.size, 0, "no orphan timer"));
  return { sw, edges, createEdge, deleteEdge, clock, markers, applied, io, advanceTo, send, sendSized, abGeneration: ab };
}

function startRun(l, { runId = "run-1", delayMs = 5000, downMs = 3000, baseline = DEFAULTS, generation = l.abGeneration } = {}) {
  return new OutageRun(defineRun({ runId, edgeId: "ab", generation, startedUs: l.clock.now, delayMs, downMs, baseline }), l.io);
}

const kinds = (l) => l.markers.map((m) => m.kind);
const at = (ms) => T0 + ms * MS;

// --- The expected trace ------------------------------------------------------------

test("expected trace: 8 of 12 A–B frames, 6 of 6 control frames, one event per transition", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  const rows = [0, 4_999, 5_000, 7_999, 8_000, 13_000];
  const trace = [];
  for (const ms of rows) {
    l.advanceTo(at(ms));
    trace.push({
      ms,
      ab: [l.send("a", 1, run), l.send("b", 1, run)],
      cd: l.send("c", 2, run),
    });
  }
  assert.deepEqual(
    trace.map((r) => [r.ms, r.ab.filter(Boolean).length, r.cd ? 1 : 0]),
    [[0, 2, 1], [4_999, 2, 1], [5_000, 0, 1], [7_999, 0, 1], [8_000, 2, 1], [13_000, 2, 1]],
  );
  assert.equal(trace.flatMap((r) => r.ab).filter(Boolean).length, 8);
  assert.equal(trace.filter((r) => r.cd).length, 6);
  assert.deepEqual(kinds(l), ["started", "down", "restored", "window-ended"]);
  assert.deepEqual(
    l.markers.map((m) => [m.kind, (m.scheduledUs - T0) / MS, (m.observedUs - T0) / MS]),
    [["started", 0, 0], ["down", 5000, 5000], ["restored", 8000, 8000], ["window-ended", 13000, 13000]],
  );
  for (const m of l.markers) assert.deepEqual(Object.keys(m).sort(), EVENT_KEYS, "no packet or key data");
  assert.equal(run.state, "done");
});

// --- Validation --------------------------------------------------------------------

test("invalid outages are rejected before anything is scheduled", () => {
  const ok = { delayMs: 5000, downMs: 3000, startedUs: T0, baseline: DEFAULTS };
  assert.deepEqual(validateOutage(ok), []);
  for (const [patch, pattern] of [
    [{ delayMs: -1 }, /delay/],
    [{ delayMs: 1.5 }, /delay/],
    [{ delayMs: Number.NaN }, /delay/],
    [{ downMs: 0 }, /duration/],
    [{ downMs: -3000 }, /duration/],
    [{ downMs: Infinity }, /duration/],
    [{ startedUs: Number.MAX_SAFE_INTEGER - 10 }, /unsafe/],
    [{ startedUs: 1.5 }, /start time/],
    [{ baseline: { ...DEFAULTS, linkUp: false } }, /already down/],
    [{ baseline: { linkUp: true } }, /all five/],
  ]) {
    assert.match(validateOutage({ ...ok, ...patch }).join("; "), pattern, JSON.stringify(patch));
  }
  assert.throws(() => defineRun({ ...ok, downMs: 0, runId: "x", edgeId: "ab", generation: 1 }), RangeError);
});

test("the run definition and baseline are immutable copies", () => {
  const baseline = { ...DEFAULTS, mtuClamp: 1200, extra: "ignored" };
  const def = defineRun({ runId: "r", edgeId: "ab", generation: 1, startedUs: T0, delayMs: 0, downMs: 1, baseline });
  baseline.mtuClamp = 0;
  assert.equal(def.baseline.mtuClamp, 1200);
  assert.ok(!("extra" in def.baseline));
  assert.ok(Object.isFrozen(def) && Object.isFrozen(def.baseline));
});

// --- Cancellation ------------------------------------------------------------------

test("stop before the fault cancels it; the link never goes down", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  l.advanceTo(at(2_000));
  run.stop();
  l.advanceTo(at(6_000));
  assert.ok(l.send("a", 1, run));
  assert.deepEqual(kinds(l), ["started", "stopped"]);
  assert.equal(l.applied.length, 0);
});

test("stop at the same instant as the down deadline wins", async (t) => {
  const l = await lab(t);
  l.clock.holdWakes = true;
  const run = startRun(l);
  l.advanceTo(at(5_000));
  run.stop(); // before the due wake fires
  l.clock.holdWakes = false;
  l.advanceTo(at(5_000));
  assert.ok(l.send("a", 1, run));
  assert.equal(l.applied.length, 0);
  assert.deepEqual(kinds(l), ["started", "stopped"]);
});

test("stop during the fault restores the baseline exactly once", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  l.advanceTo(at(6_000));
  assert.equal(l.send("a", 1, run), false);
  run.stop();
  run.stop();
  l.advanceTo(at(9_000));
  assert.ok(l.send("a", 1, run));
  assert.deepEqual(l.applied.map((a) => a.config), [{ linkUp: false }, DEFAULTS]);
  assert.deepEqual(kinds(l), ["started", "down", "restored", "stopped"]);
});

// --- Late wakes and clock jumps ---------------------------------------------------

test("a late wake within the fault shortens it and records skew", async (t) => {
  const l = await lab(t);
  l.clock.holdWakes = true;
  const run = startRun(l);
  l.advanceTo(at(6_200));
  l.clock.holdWakes = false;
  l.advanceTo(at(6_200)); // wake arrives 1.2 s late
  const down = l.markers.find((m) => m.kind === "down");
  assert.equal((down.observedUs - down.scheduledUs) / MS, 1_200);
  l.advanceTo(at(8_000));
  assert.ok(l.send("a", 1, run), "restored on schedule, not extended");
  l.advanceTo(at(13_000));
  assert.equal(run.state, "done");
});

test("a wake after the whole outage records it as missed and never forces it", async (t) => {
  const l = await lab(t);
  l.clock.holdWakes = true;
  const run = startRun(l);
  l.advanceTo(at(9_000));
  l.clock.holdWakes = false;
  l.advanceTo(at(9_000));
  assert.ok(l.send("a", 1, run));
  assert.equal(l.applied.length, 0, "no late outage");
  l.advanceTo(at(13_000));
  assert.deepEqual(kinds(l), ["started", "missed", "window-ended"]);
});

test("a long wake delay past the window ends the run in one reconcile", async (t) => {
  const l = await lab(t);
  l.clock.holdWakes = true;
  const run = startRun(l);
  l.advanceTo(at(60_000));
  l.clock.holdWakes = false;
  l.advanceTo(at(60_000));
  assert.deepEqual(kinds(l), ["started", "missed", "window-ended"]);
  assert.equal(run.state, "done");
});

test("a clock jump is reconciled before the next frame, ahead of the timer", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  l.advanceTo(at(5_000));
  assert.equal(l.send("a", 1, run), false);
  l.clock.holdWakes = true;
  l.advanceTo(at(9_500)); // jump; timer not yet run
  assert.ok(l.send("a", 1, run), "frame-time reconcile restores first");
  l.clock.holdWakes = false;
  l.advanceTo(at(13_000));
  assert.deepEqual(kinds(l), ["started", "down", "restored", "window-ended"]);
});

// --- Edge lifetime -----------------------------------------------------------------

test("deleting the edge invalidates the run; a recreated edge on the same VLAN is untouched", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  l.advanceTo(at(6_000));
  l.deleteEdge("ab");
  const fresh = l.createEdge("ab", ["a", "b"], 1, { ...DEFAULTS, mtuClamp: 1400 }); // reused id and VLAN
  l.advanceTo(at(8_000));
  assert.ok(l.send("a", 1, run), "new edge delivers");
  assert.equal(l.sendSized("a", 1500), false, "new edge keeps its own settings");
  assert.deepEqual(l.applied.map((a) => a.config), [{ linkUp: false }], "no restore into the new edge");
  assert.deepEqual(kinds(l), ["started", "down", "invalidated"]);
  assert.notEqual(fresh, l.abGeneration);
});

test("clearing the capture drops markers but not link state", async (t) => {
  const l = await lab(t);
  const run = startRun(l);
  l.advanceTo(at(5_500));
  l.sw.request({ type: "clear-capture" });
  l.markers.length = 0; // the UI drops historical markers with the capture
  assert.equal(l.send("a", 1, run), false, "still down");
  l.advanceTo(at(8_000));
  assert.ok(l.send("a", 1, run));
  l.advanceTo(at(13_000));
  assert.deepEqual(kinds(l), ["restored", "window-ended"]);
});

// --- Repeat runs and baselines -----------------------------------------------------

test("run again uses a fresh id and the current baseline; stale callbacks do nothing", async (t) => {
  const l = await lab(t);
  const first = startRun(l, { runId: "run-1" });
  const staleWake = [...l.clock.timers.values()][0].fn;
  first.stop();
  l.markers.length = 0;
  l.applied.length = 0;

  const baseline = { ...DEFAULTS, mtuClamp: 1200, latencyMs: 0 };
  l.io.apply("ab", baseline); // user edits the link between runs
  l.applied.length = 0;
  const second = startRun(l, { runId: "run-2", baseline, delayMs: 1000, downMs: 1000 });
  staleWake(); // a callback from the stopped run
  assert.deepEqual(kinds(l), ["started"]);
  l.advanceTo(at(1_500));
  l.advanceTo(at(2_000));
  assert.deepEqual(l.applied.map((a) => a.config), [{ linkUp: false }, baseline], "full baseline restored");
  assert.ok(l.sendSized("a", 1000), "below restored MTU");
  assert.equal(l.sendSized("a", 1300), false, "restored MTU clamp still applies");
  l.advanceTo(at(2_000 + OBSERVATION_MS));
  assert.ok(l.markers.every((m) => m.runId === "run-2"));
  assert.equal(second.state, "done");
});

// --- Open semantics (documented in the brief) ----------------------------------------

test("observed: a frame already delayed when the link goes down is still delivered", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const l = await lab(t);
  const baseline = { ...DEFAULTS, latencyMs: 200 };
  l.io.apply("ab", baseline);
  const run = startRun(l, { delayMs: 100, downMs: 3000, baseline });
  assert.equal(l.send("a", 1, run), false, "held for 200 ms latency");
  l.advanceTo(at(100));
  assert.equal(kinds(l).at(-1), "down");
  const before = l.sw.delivered.length;
  t.mock.timers.tick(200);
  assert.equal(l.sw.delivered.length, before + 1, "in-flight frame arrives during the outage");
  assert.equal(l.send("a", 1, run), false, "new frames are dropped");
  run.stop();
});
