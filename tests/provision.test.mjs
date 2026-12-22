import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  PhaseOutputParser,
  ProvisionCanceled,
  challengeInterfaceCommand,
  normalizeSerialLine,
  parseEndLine,
  phaseId,
  probeDeadlineMs,
  provisionRun,
  renderPhaseCommand,
  renderProbeCommand,
  renderRequireCommand,
  validateProbe,
} from "../src/challenges/provision.ts";

const ROOT = resolve(import.meta.dirname, "..");
const bytes = (s) => [...Buffer.from(s, "latin1")];

// --- Markers ---------------------------------------------------------------------

test("the echoed command never matches; the printed marker does", () => {
  const id = phaseId(7, "nginx", "setup", 3);
  const line = renderPhaseCommand(id, "sh /tmp/challenge/setup-nginx.sh");
  assert.equal(parseEndLine(line), null, "raw command");
  assert.equal(parseEndLine(`root@nginx:~# ${line}`), null, "echo after prompt");
  assert.deepEqual(parseEndLine(`RBX_END_${id}:0`), { id, status: 0 });
  assert.deepEqual(parseEndLine(`\x1b[?2004l\rRBX_END_${id}:127\r`), { id, status: 127 }, "bracketed paste + CR");
  assert.equal(parseEndLine(`RBX_END_${id}:0 trailing`), null, "whole line only");
  assert.equal(parseEndLine(`xRBX_END_${id}:0`), null);
});

test("parser buffers markers split across serial chunks", () => {
  const p = new PhaseOutputParser();
  const id = phaseId(1, "client", "boot", 1);
  const stream = `noise\r\n${renderPhaseCommand(id, "true")}\r\n\x1b[?2004l\r\nRBX_END_${id}:0\r\nprompt# `;
  const found = [];
  for (let i = 0; i < stream.length; i += 5) found.push(...p.feed(bytes(stream.slice(i, i + 5))));
  assert.deepEqual(found, [{ id, status: 0 }]);
});

test("ids carry run, node and phase and stay shell-safe", () => {
  assert.equal(phaseId(12, "app", "probe", 4), "r12-app-probe-4");
  assert.notEqual(phaseId(1, "app", "boot", 1), phaseId(2, "app", "boot", 1), "reused node id, new run");
  assert.throws(() => renderPhaseCommand("bad id;rm", "true"));
  assert.equal(normalizeSerialLine("\x1b]0;title\x07 hi \r"), "hi");
});

test("rendered phases report exit status through a real shell", () => {
  const run = (cmd) => new PhaseOutputParser().feed(bytes(execFileSync("bash", ["-c", cmd], { encoding: "latin1" })));
  assert.deepEqual(run(renderPhaseCommand("a1", "printf no-newline")), [{ id: "a1", status: 0 }]);
  assert.deepEqual(run(renderPhaseCommand("a2", "false")), [{ id: "a2", status: 1 }]);
  assert.deepEqual(run(renderPhaseCommand("a3", "(exit 3)")), [{ id: "a3", status: 3 }]);
  assert.deepEqual(run(renderPhaseCommand("a4", "sleep 0 &")), [{ id: "a4", status: 0 }], "trailing background job");
  // The probe loop exits only its subshell; the marker still prints after a failure.
  const probe = renderProbeCommand({ kind: "http", url: "http://127.0.0.1:1/none", expectBody: "ok", deadlineMs: 1000 });
  assert.deepEqual(run(renderPhaseCommand("a5", probe)), [{ id: "a5", status: 1 }]);
});

// --- Manifests -------------------------------------------------------------------

const manifests = readdirSync(join(ROOT, "scenarios"), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => JSON.parse(readFileSync(join(ROOT, "scenarios", d.name, "scenario.json"), "utf8")));
const node = (id, nodeId) => manifests.find((m) => m.id === id).nodes.find((n) => n.id === nodeId);

test("every readiness probe validates and renders", () => {
  for (const m of manifests) {
    for (const n of m.nodes) {
      if (n.readiness === undefined) continue;
      assert.deepEqual(validateProbe(n.readiness), [], `${m.id}/${n.id}`);
      execFileSync("bash", ["-n", "-c", renderPhaseCommand("x", renderProbeCommand(n.readiness))]);
    }
  }
});

test("probes check the intended starting condition, not learner success", () => {
  assert.deepEqual(node("01-missing-intermediate", "nginx").readiness, { kind: "tcp-listen", port: 443 });
  assert.equal(node("01-missing-intermediate", "client").readiness, undefined, "client: setup exit status");
  assert.equal(node("02-pmtud-blackhole", "server").readiness.url, "http://127.0.0.1/health");
  assert.equal(node("02-pmtud-blackhole", "client").readiness, undefined, "client: boot ack");
  const app = node("03-jvm-memory-leak", "app").readiness;
  assert.equal(app.url, "http://127.0.0.1:8080/health");
  assert.ok(probeDeadlineMs(app) >= 90_000, "JVM gets a longer deadline");
  assert.ok(!renderProbeCommand(node("01-missing-intermediate", "nginx").readiness).includes("curl"), "TLS chain not validated");
});

test("invalid probes are rejected", () => {
  assert.match(validateProbe({ kind: "http", url: "http://evil/;rm -rf /", expectBody: "ok" }).join(), /url/);
  assert.match(validateProbe({ kind: "http", url: "http://127.0.0.1/x", expectBody: "o'k" }).join(), /expectBody/);
  assert.match(validateProbe({ kind: "tcp-listen", port: 0 }).join(), /port/);
  assert.match(validateProbe({ kind: "ping" }).join(), /unknown/);
});

test("interface bring-up matches the Sandbox renderer", () => {
  assert.equal(challengeInterfaceCommand({ ip: "10.0.1.1/24", vlanId: 1 }), "ip link set eth0 up && ip addr replace 10.0.1.1/24 dev eth0");
  assert.match(challengeInterfaceCommand({ ip: "10.0.2.1/24", vlanId: 2 }), /eth0\.2/);
});

// --- Coordinator -----------------------------------------------------------------

class FakeClock {
  constructor() {
    this.now = 0;
    this.seq = 0;
    this.timers = new Map();
  }
  setTimeout(fn, ms) {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(id) {
    this.timers.delete(id);
  }
  advance(ms) {
    this.now += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.now && this.timers.has(id)) {
        this.timers.delete(id);
        t.fn();
      }
    }
  }
  get pending() {
    return this.timers.size;
  }
}

const tick = () => new Promise((r) => setImmediate(r));

/** Fake workers that record posts; a closed channel stops delivering, as in App. */
function fakeTransport({ assets = {} } = {}) {
  const workers = new Map();
  const fetches = [];
  return {
    workers,
    fetches,
    boot(node, bootstrap, listener) {
      const w = { node, bootstrap, listener, posted: [], closed: false, alive: true };
      workers.set(node.id, w);
      return {
        post: (msg) => {
          if (!w.alive) return false;
          w.posted.push(msg);
          return true;
        },
        close: () => {
          w.closed = true;
        },
      };
    },
    fetchAsset(name, signal) {
      let resolveFetch;
      const p = new Promise((r) => (resolveFetch = r));
      fetches.push({ name, signal, resolve: () => resolveFetch(new TextEncoder().encode(assets[name] ?? name).buffer) });
      return p;
    },
    emit(nodeId, ev) {
      const w = workers.get(nodeId);
      if (!w.closed) w.listener({ nodeId, ...ev });
    },
    last(nodeId, type) {
      return workers.get(nodeId).posted.filter((m) => m.type === type).at(-1);
    },
  };
}

function start(nodes, overrides = {}) {
  const clock = new FakeClock();
  const transport = fakeTransport();
  const controller = new AbortController();
  const progress = [];
  let outcome = { state: "pending" };
  let unwound = false;
  const run = provisionRun({
    onUnwound: () => (unwound = true),
    runId: overrides.runId ?? 1,
    nodes,
    transport: overrides.transport ?? transport,
    clock,
    signal: controller.signal,
    onProgress: (p) => progress.push(p),
    timeouts: { bootMs: 10_000, uploadMs: 10_000, setupMs: 10_000, probeSlackMs: 5_000 },
  });
  run.then(
    () => (outcome = { state: "resolved" }),
    (error) => (outcome = { state: "rejected", error }),
  );
  return { clock, transport: overrides.transport ?? transport, controller, progress, run, outcome: () => outcome, unwound: () => unwound };
}

const client = { id: "client", label: "client", role: "linux", ip: "10.0.1.1/24", vlanId: 1, setupCommands: [] };
const server = {
  id: "server",
  label: "server",
  role: "nginx",
  ip: "10.0.1.2/24",
  vlanId: 1,
  uploads: [{ asset: "setup-server.sh", destPath: "/tmp/challenge/setup-server.sh" }],
  setupCommands: ["sh /tmp/challenge/setup-server.sh"],
  readiness: { kind: "http", url: "http://127.0.0.1/health", expectBody: "ok" },
};

async function ackBoot(t, nodeId, status = 0) {
  await tick();
  t.emit(nodeId, { type: "phase-done", id: t.workers.get(nodeId).bootstrap.ackId, status });
  await tick();
}
async function finishUpload(t, nodeId) {
  await tick();
  t.fetches.find((f) => !f.done && (f.done = true)).resolve();
  await tick();
  const up = t.last(nodeId, "upload-file");
  t.emit(nodeId, { type: "upload-done", transferId: up.transferId, path: up.path, size: 1 });
  await tick();
}
async function finishPhase(t, nodeId, status = 0) {
  await tick();
  t.emit(nodeId, { type: "phase-done", id: t.last(nodeId, "run-phase").id, status });
  await tick();
}

function assertSettledClean(r) {
  assert.equal(r.clock.pending, 0, "no scheduled timers");
  assert.ok(r.unwound(), "every node chain settled; none left suspended");
  for (const w of r.transport.workers.values()) assert.ok(w.closed, `${w.node.id} listener removed`);
}

test("two nodes: ready only after the last probe; input released with a clear", async () => {
  const r = start([client, server]);
  const t = r.transport;
  assert.equal(t.workers.get("client").bootstrap.waitForUpload, false);
  assert.equal(t.workers.get("server").bootstrap.waitForUpload, true);
  assert.match(t.workers.get("server").bootstrap.initCommands[0], /10\.0\.1\.2\/24 dev eth0/);

  await ackBoot(t, "client");
  assert.equal(r.outcome().state, "pending", "upload-free client alone is not enough");
  assert.equal(t.workers.get("client").posted.length, 0, "client needs no uploads or setup");

  await ackBoot(t, "server");
  await finishUpload(t, "server");
  const setup = t.last("server", "run-phase");
  assert.equal(setup.command, "sh /tmp/challenge/setup-server.sh");
  await finishPhase(t, "server");
  const probe = t.last("server", "run-phase");
  assert.match(probe.command, /curl .*127\.0\.0\.1\/health/);
  assert.equal(r.outcome().state, "pending", "still pending during the probe");
  await finishPhase(t, "server");
  await tick();

  assert.equal(r.outcome().state, "resolved");
  for (const id of ["client", "server"]) {
    assert.deepEqual(t.last(id, "release-input"), { type: "release-input", clearScreen: true });
  }
  assert.deepEqual([...new Set(r.progress.map((p) => p.phase))], ["boot", "upload", "setup", "probe"]);
  assertSettledClean(r);
});

test("the requirement command reports the first missing command", () => {
  const status = (requires) => {
    try {
      execFileSync("sh", ["-c", renderRequireCommand(requires)], { stdio: "pipe" });
      return 0;
    } catch (err) {
      return err.status;
    }
  };
  assert.equal(status(["sh", "cat"]), 0);
  assert.equal(status(["sh", "reprobox-missing", "reprobox-other"]), 2);
  assert.throws(() => renderRequireCommand(["curl; reboot"]), /invalid command name/);
});

test("requirements are checked before uploads; an outdated image is named as the cause", async () => {
  const node = { ...server, requires: ["nginx", "bird"] };
  const ok = start([node]);
  await ackBoot(ok.transport, "server");
  assert.match(ok.transport.last("server", "run-phase").command, /for c in nginx bird;/);
  assert.equal(ok.transport.fetches.length, 0, "nothing fetched before the check passes");
  await finishPhase(ok.transport, "server");
  assert.equal(ok.transport.fetches.length, 1);
  ok.controller.abort();
  ok.transport.fetches[0].resolve();
  await tick();
  assertSettledClean(ok);

  const old = start([node]);
  await ackBoot(old.transport, "server");
  await finishPhase(old.transport, "server", 2);
  assert.match(old.outcome().error.message, /server: this level needs "bird", which the cached VM image does not include/);
  assert.equal(old.transport.fetches.length, 0);
  assertSettledClean(old);
});

test("a worker failure during sibling setup settles once and stops progress", async () => {
  const r = start([client, server]);
  const t = r.transport;
  await ackBoot(t, "server");
  await finishUpload(t, "server");
  t.emit("client", { type: "error", message: "OPFS read failed" });
  await tick();
  assert.equal(r.outcome().state, "rejected");
  assert.match(r.outcome().error.message, /^client: OPFS read failed/);
  const progressed = r.progress.length;
  // Late replies from the sibling change nothing.
  t.workers.get("server").closed = false;
  t.emit("server", { type: "phase-done", id: t.last("server", "run-phase").id, status: 0 });
  t.emit("client", { type: "error", message: "second fault" });
  await tick();
  assert.equal(r.outcome().error.message, "client: OPFS read failed");
  assert.equal(r.progress.length, progressed, "failed runs never return to progress");
  assert.deepEqual(t.last("server", "release-input"), { type: "release-input", clearScreen: false });
  t.workers.get("server").closed = true;
  assertSettledClean(r);
});

test("a lost boot reply times out naming node and phase", async () => {
  const r = start([client]);
  await tick();
  r.clock.advance(10_000);
  await tick();
  assert.equal(r.outcome().state, "rejected");
  assert.match(r.outcome().error.message, /client: timed out after 10s waiting for boot/);
  assertSettledClean(r);
});

test("bootstrap and setup exit statuses are enforced", async () => {
  const a = start([client]);
  await ackBoot(a.transport, "client", 1);
  assert.match(a.outcome().error.message, /client: bootstrap exited with status 1/);

  const b = start([server]);
  await ackBoot(b.transport, "server");
  await finishUpload(b.transport, "server");
  await finishPhase(b.transport, "server", 2);
  assert.match(b.outcome().error.message, /server: setup exited with status 2/);
  assertSettledClean(b);
});

test("a probe that never passes fails the run", async () => {
  const r = start([server]);
  const t = r.transport;
  await ackBoot(t, "server");
  await finishUpload(t, "server");
  await finishPhase(t, "server");
  await finishPhase(t, "server", 1);
  assert.match(r.outcome().error.message, /server: readiness \(http:\/\/127\.0\.0\.1\/health answering\) exited with status 1/);
});

test("worker-side phase errors and upload errors are terminal", async () => {
  const a = start([server]);
  await ackBoot(a.transport, "server");
  await finishUpload(a.transport, "server");
  await tick();
  a.transport.emit("server", { type: "phase-error", id: a.transport.last("server", "run-phase").id, message: "no completion marker within 10s" });
  await tick();
  assert.match(a.outcome().error.message, /server: setup failed: no completion marker/);

  const b = start([server]);
  await ackBoot(b.transport, "server");
  await tick();
  b.transport.fetches[0].resolve();
  await tick();
  b.transport.emit("server", { type: "upload-error", transferId: b.transport.last("server", "upload-file").transferId, message: "ERR destination is a symlink" });
  await tick();
  assert.match(b.outcome().error.message, /server: upload of setup-server.sh failed: ERR destination/);
  assertSettledClean(b);
});

test("duplicate end markers and stale ids are ignored", async () => {
  const r = start([server]);
  const t = r.transport;
  await ackBoot(t, "server");
  t.emit("server", { type: "phase-done", id: t.workers.get("server").bootstrap.ackId, status: 9 });
  t.emit("server", { type: "phase-done", id: "r0-server-setup-1", status: 9 });
  await finishUpload(t, "server");
  await finishPhase(t, "server");
  const probeId = t.last("server", "run-phase").id;
  await finishPhase(t, "server");
  t.emit("server", { type: "phase-done", id: probeId, status: 1 });
  await tick();
  assert.equal(r.outcome().state, "resolved");
});

test("cancel during an asset fetch posts nothing later", async () => {
  const r = start([server]);
  const t = r.transport;
  await ackBoot(t, "server");
  await tick();
  assert.equal(t.fetches.length, 1);
  r.controller.abort();
  await tick();
  assert.ok(r.outcome().error instanceof ProvisionCanceled);
  assert.ok(t.fetches[0].signal.aborted, "fetch signal aborted");
  t.fetches[0].resolve();
  await tick();
  assert.equal(t.last("server", "upload-file"), undefined, "late fetch never posted");
  assertSettledClean(r);
});

test("reset with a reused node id: old run's late replies cannot touch the new run", async () => {
  const shared = fakeTransport();
  const first = start([server], { transport: shared, runId: 1 });
  await ackBoot(shared, "server");
  await tick();
  const oldWorker = shared.workers.get("server");
  const oldFetch = shared.fetches[0];
  first.controller.abort(); // Reset Level
  await tick();
  oldWorker.alive = false;

  const second = start([server], { transport: shared, runId: 2 });
  const newWorker = shared.workers.get("server");
  assert.notEqual(newWorker.bootstrap.ackId, oldWorker.bootstrap.ackId);
  // Old run: late fetch and late upload ack.
  oldFetch.done = true;
  oldFetch.resolve();
  oldWorker.closed = false;
  oldWorker.listener({ nodeId: "server", type: "phase-done", id: oldWorker.bootstrap.ackId, status: 0 });
  await tick();
  assert.equal(newWorker.posted.length, 0, "nothing from run 1 reached the new worker");
  assert.equal(second.outcome().state, "pending");

  await ackBoot(shared, "server");
  await finishUpload(shared, "server");
  await finishPhase(shared, "server");
  await finishPhase(shared, "server");
  assert.equal(second.outcome().state, "resolved");
  assert.ok(first.outcome().error instanceof ProvisionCanceled);
  assert.equal(second.clock.pending, 0);
});

test("a replaced worker is reported instead of posting to it", async () => {
  const r = start([server]);
  const t = r.transport;
  await ackBoot(t, "server");
  await tick();
  t.workers.get("server").alive = false;
  t.fetches[0].resolve();
  await tick();
  assert.match(r.outcome().error.message, /server: worker is no longer available/);
});

test("boot failure from the transport rejects the run", async () => {
  const clock = new FakeClock();
  await assert.rejects(
    provisionRun({
      runId: 1,
      nodes: [client],
      clock,
      signal: new AbortController().signal,
      transport: { boot: () => { throw new Error("Network switch is not running"); }, fetchAsset: async () => new ArrayBuffer(0) },
    }),
    /Network switch is not running/,
  );
  assert.equal(clock.pending, 0);
});

test("an already-aborted signal settles immediately", async () => {
  const controller = new AbortController();
  controller.abort();
  const t = fakeTransport();
  await assert.rejects(
    provisionRun({ runId: 1, nodes: [client], clock: new FakeClock(), signal: controller.signal, transport: t }),
    ProvisionCanceled,
  );
  assert.equal(t.workers.size, 0, "nothing booted");
});
