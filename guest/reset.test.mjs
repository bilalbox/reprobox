import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildResetCommands,
  joinShellCommands,
  renderInterfaceCommand,
} from "../src/flex/interfaces.ts";
import { restoreVm, stateArrayBuffer, withTimeout } from "./vm-harness.mjs";

const UNTAGGED = { iface: "eth0", ip: "10.0.1.5/24", vlanId: 1 };
const TAGGED = { iface: "eth0.7", ip: "10.0.7.5/24", vlanId: 7 };

async function addresses(console) {
  const r = await console.run("ip -color=never -o -4 addr", { phase: "read addresses" });
  assert.equal(r.status, 0);
  return r.output
    .map((l) => l.match(/^\d+:\s+(\S+)\s+inet\s+(\S+)/))
    .filter(Boolean)
    .map(([, iface, ip]) => `${iface.replace(/@.*/, "")} ${ip}`)
    .filter((s) => !s.startsWith("lo "))
    .sort();
}

/** Same sequence as vm-node resetNode: restore the cached state slice, then run. */
async function restoreSnapshot(emulator, stateBuffer) {
  let started = 0;
  const onStart = () => started++;
  emulator.add_listener("emulator-started", onStart);
  try {
    await emulator.restore_state(stateBuffer.slice(0));
    emulator.run();
    await withTimeout(
      (async () => {
        while (started === 0) await delay(20);
      })(),
      30_000,
      "reset: emulator-started",
    );
    await delay(500); // observe any duplicate completion event
  } finally {
    emulator.remove_listener("emulator-started", onStart);
  }
  return started;
}

/** Same as vm-node flushBootstrap: one joined line after a short settle. */
async function bootstrap(console, commands) {
  await delay(150);
  console.send(`\n${joinShellCommands(commands)}\n`);
}

test("snapshot reset restores live canvas interfaces", { timeout: 180_000 }, async (t) => {
  const { emulator, console } = await restoreVm(t);
  const stateBuffer = stateArrayBuffer();
  console.send("\n");

  for (const a of [UNTAGGED, TAGGED]) {
    const r = await console.run(renderInterfaceCommand(a), { phase: `configure ${a.iface}` });
    assert.equal(r.status, 0, `configure ${a.iface}`);
  }
  assert.deepEqual(await addresses(console), ["eth0 10.0.1.5/24", "eth0.7 10.0.7.5/24"]);

  // Without replay the restored guest loses canvas-owned addresses.
  assert.equal(await restoreSnapshot(emulator, stateBuffer), 1, "one completion event per reset");
  console.send("\n");
  assert.deepEqual(await addresses(console), [], "restore drops configured addresses");

  // Reset with replay: both assignments return.
  assert.equal(await restoreSnapshot(emulator, stateBuffer), 1);
  await bootstrap(console, buildResetCommands("node-5", [UNTAGGED, TAGGED], []));
  assert.deepEqual(await addresses(console), ["eth0 10.0.1.5/24", "eth0.7 10.0.7.5/24"]);
  assert.deepEqual((await console.run("hostname")).output, ["node-5"]);

  // Tagged link removed before the next reset: only the remaining address returns.
  assert.equal(await restoreSnapshot(emulator, stateBuffer), 1);
  await bootstrap(console, buildResetCommands("node-5", [UNTAGGED], []));
  assert.deepEqual(await addresses(console), ["eth0 10.0.1.5/24"]);
  assert.notEqual((await console.run("ip link show eth0.7")).status, 0, "eth0.7 not recreated");
});
