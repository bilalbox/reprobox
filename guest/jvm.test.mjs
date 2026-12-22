import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FLEX_NODE_TEMPLATES } from "../src/flex/types.ts";
import { restoreVm } from "./vm-harness.mjs";

const HEALTH_DEADLINE_MS = 90_000;
// The exact Sandbox "JVM 21 App Node" template command.
const JVM_TEMPLATE = FLEX_NODE_TEMPLATES.find((t) => t.id === "jvm");

/** Count only; never read key material. Keys from curl itself are excluded via env -u. */
async function keylogLines(console) {
  const r = await console.run("wc -l < /run/sslkeylog.log", { phase: "keylog line count" });
  assert.equal(r.status, 0, "keylog file is readable");
  return Number(r.output.at(-1));
}

test("Sandbox JVM template serves HTTP and verified TLS with key logging", { timeout: 240_000 }, async (t) => {
  assert.ok(JVM_TEMPLATE, "jvm template exists");
  const { console } = await restoreVm(t);
  console.send("\n");

  const modules = await console.run(
    "/opt/jdk-slim/bin/java --list-modules | grep -c '^java.instrument@'",
    { phase: "runtime module list", timeoutMs: 60_000 },
  );
  assert.deepEqual(modules.output, ["1"], "java.instrument module missing from slim runtime");

  for (const cmd of JVM_TEMPLATE.initCommands) {
    const started = await console.run(cmd, { phase: "launch template" });
    assert.equal(started.status, 0, "template launch command");
  }

  const deadline = Date.now() + HEALTH_DEADLINE_MS;
  let httpBody = null;
  while (Date.now() < deadline) {
    const alive = await console.run("pgrep -f 'LabServer' >/dev/null", { phase: "jvm alive" });
    if (alive.status !== 0) {
      const diag = await console.run(
        "grep -m 3 -iE 'instrument|agent|error|exception' /tmp/lab.log",
        { phase: "startup diagnostic" },
      );
      assert.fail(`JVM exited during agent startup: ${diag.output.join(" | ")}`);
    }
    const health = await console.run(
      "curl -sS --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/health; echo; curl -fsS --max-time 5 http://127.0.0.1:8080/health",
      { phase: "http health", timeoutMs: 20_000 },
    );
    if (health.status === 0 && health.output[0] === "200") {
      httpBody = health.output.slice(1).join("\n");
      break;
    }
    await delay(1_000);
  }
  assert.ok(httpBody !== null, `HTTP /health did not return 200 within ${HEALTH_DEADLINE_MS} ms`);
  assert.match(httpBody, /^ok tlsMode=normal$/, "HTTP body comes from LabServer");

  const before = await keylogLines(console);
  // HTTPS starts after the SSL context loads, so poll it within the same deadline.
  let tlsBody = null;
  let lastTls = null;
  while (Date.now() < deadline) {
    lastTls = await console.run(
      "env -u SSLKEYLOGFILE curl -sS --max-time 20 --cacert /opt/lab/certs/ca.crt -o /tmp/tls-health -w '%{http_code}' https://localhost:8443/health; echo; cat /tmp/tls-health",
      { phase: "https health", timeoutMs: 40_000 },
    );
    if (lastTls.status === 0 && lastTls.output[0] === "200") {
      tlsBody = lastTls.output.slice(1).join("\n");
      break;
    }
    await delay(1_000);
  }
  assert.ok(
    tlsBody !== null,
    `verified HTTPS /health did not return 200 within ${HEALTH_DEADLINE_MS} ms (last status ${lastTls?.status}, code ${lastTls?.output[0]})`,
  );
  assert.match(tlsBody, /^ok tlsMode=normal$/, "HTTPS body comes from LabServer");

  // The agent writes asynchronously; allow a short bounded window for the flush.
  let after = before;
  for (let i = 0; i < 10 && after <= before; i++) {
    after = await keylogLines(console);
    if (after <= before) await delay(500);
  }
  assert.ok(after > before, "TLS key log did not grow after the handshake");

  const still = await console.run("pgrep -f 'LabServer' >/dev/null", { phase: "jvm still running" });
  assert.equal(still.status, 0, "JVM still running after requests");
});
