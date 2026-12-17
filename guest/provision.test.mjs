// Real challenge setup in the guest, one restored VM per fixture, sequentially:
//   node --test --test-concurrency=1 guest/provision.test.mjs
// Uses the same bootstrap, marker, upload-ready and probe code as the app.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  PhaseOutputParser,
  challengeInterfaceCommand,
  phaseId,
  probeDeadlineMs,
  renderPhaseCommand,
  renderProbeCommand,
} from "../src/challenges/provision.ts";
import { joinShellCommands } from "../src/flex/interfaces.ts";
import { buildUploadFrame } from "../src/lib/upload-frame.ts";
import { uploadReadyCommand, waitForUploadReceiver } from "../src/lib/upload-ready.ts";
import { requireImages, restoreVm, sendUpload, withTimeout } from "./vm-harness.mjs";

const SCENARIOS = resolve(import.meta.dirname, "../scenarios");
const scenarios = new Map(
  readdirSync(SCENARIOS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const manifest = JSON.parse(readFileSync(join(SCENARIOS, d.name, "scenario.json"), "utf8"));
      return [manifest.id, { dir: join(SCENARIOS, d.name), manifest }];
    }),
);

requireImages();

/** Marked phases parsed from raw serial0 bytes, exactly as the worker does. */
function phaseRunner(t, emulator) {
  const parser = new PhaseOutputParser();
  const waiters = new Map();
  const listener = (byte) => {
    const end = parser.push(byte);
    if (end) waiters.get(end.id)?.(end.status);
  };
  emulator.add_listener("serial0-output-byte", listener);
  t.after(() => emulator.remove_listener("serial0-output-byte", listener));
  let seq = 0;
  return async (nodeId, phase, command, ms, { leadingNewline = false } = {}) => {
    const id = phaseId(1, nodeId, phase, ++seq);
    const done = new Promise((r) => waiters.set(id, r));
    emulator.serial0_send(`${leadingNewline ? "\n" : ""}${renderPhaseCommand(id, command)}\n`);
    try {
      return await withTimeout(done, ms, `${nodeId} ${phase}`);
    } finally {
      waiters.delete(id);
    }
  };
}

async function provisionNode(t, scenarioId, nodeId) {
  const { dir, manifest } = scenarios.get(scenarioId);
  const node = manifest.nodes.find((n) => n.id === nodeId);
  const { emulator } = await restoreVm(t);
  const run = phaseRunner(t, emulator);
  const uploads = node.uploads ?? [];

  // Bootstrap as vm-node sends it for a challenge node.
  const receiver = uploads.length ? waitForUploadReceiver(emulator) : null;
  const bootCmds = [`hostname ${node.id}`, challengeInterfaceCommand(node)];
  if (uploads.length) bootCmds.push(uploadReadyCommand);
  assert.equal(await run(node.id, "boot", joinShellCommands(bootCmds), 60_000, { leadingNewline: true }), 0, "bootstrap");

  if (receiver) assert.ok(await receiver, "upload receiver ready");
  for (const u of uploads) {
    const data = new Uint8Array(readFileSync(join(dir, "assets", u.asset)));
    const { final } = await sendUpload(emulator, buildUploadFrame(u.destPath, data));
    assert.equal(final, `OK ${u.destPath} ${data.byteLength}`, `upload ${u.asset}`);
  }

  const setup = node.setupCommands ?? [];
  if (setup.length) assert.equal(await run(node.id, "setup", setup.join(" && "), 90_000), 0, "setup");

  if (node.readiness) {
    const status = await run(node.id, "probe", renderProbeCommand(node.readiness), probeDeadlineMs(node.readiness) + 20_000);
    assert.equal(status, 0, `readiness ${JSON.stringify(node.readiness)}`);
  }
  return { emulator, run };
}

test("01 nginx: TLS listener up on 443 with its intentionally broken chain", { timeout: 180_000 }, async (t) => {
  const { run } = await provisionNode(t, "01-missing-intermediate", "nginx");
  // Starting condition, not success: strict verification still fails.
  const strict = await run("nginx", "check", "curl -s --max-time 5 --cacert /opt/lab/certs/ca.crt https://localhost/ >/dev/null", 20_000);
  assert.notEqual(strict, 0, "chain must still be broken");
});

test("01 client: setup exit status; failures are detected", { timeout: 180_000 }, async (t) => {
  const { run } = await provisionNode(t, "01-missing-intermediate", "client");
  assert.equal(await run("client", "check", "grep -q lab.local /etc/hosts", 10_000), 0);
  // Deliberate test-only failures: a failing command and an unmet probe.
  assert.equal(await run("client", "fail", "sh -c 'exit 7'", 10_000), 7);
  const unmet = renderProbeCommand({ kind: "tcp-listen", port: 9, deadlineMs: 2000 });
  assert.equal(await run("client", "probe", unmet, 20_000), 1);
  assert.equal(await run("client", "after", "true", 10_000), 0, "login shell survived the probe");
});

test("02 server: nginx /health answers on loopback", { timeout: 180_000 }, async (t) => {
  await provisionNode(t, "02-pmtud-blackhole", "server");
});

test("03 app: billing service /health answers on 8080", { timeout: 300_000 }, async (t) => {
  const { run } = await provisionNode(t, "03-jvm-memory-leak", "app");
  assert.equal(await run("app", "check", "pgrep -f billing-service.jar >/dev/null", 10_000), 0);
});
