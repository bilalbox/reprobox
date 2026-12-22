// Runs a bundled challenge headlessly: one VM per worker thread, wired through
// the real l2-switch module and provisioned by the app's own provisionRun.
// Not a test file itself. Use one test file per challenge: the switch fixture
// installs process-wide worker globals.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { provisionRun } from "../src/challenges/provision.ts";
import { openSwitch } from "../tests/fixtures/switch.mjs";
import { requireImages } from "./vm-harness.mjs";

const SCENARIOS = resolve(import.meta.dirname, "../scenarios");

/** Upper bound for a whole challenge test, including a slow or busy host. */
export const CHALLENGE_TIMEOUT_MS = 300_000;

function loadScenario(number) {
  const slug = readdirSync(SCENARIOS).find((name) => name.startsWith(`${number}-`));
  assert.ok(slug, `no scenario ${number}`);
  const dir = join(SCENARIOS, slug);
  return { dir, manifest: JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8")) };
}

/**
 * Boots and provisions scenario `number` ("01"). Resolves once every node has
 * passed its readiness probe, exactly when the app would hand over the terminal.
 */
export async function startChallenge(t, number) {
  requireImages();
  const { dir, manifest } = loadScenario(number);
  const sw = await openSwitch(t);
  const workers = new Map();
  t.after(() => Promise.all([...workers.values()].map((w) => w.terminate())));
  const execs = new Map();
  let execId = 0;

  await provisionRun({
    runId: 1,
    nodes: manifest.nodes,
    signal: new AbortController().signal,
    clock: globalThis,
    transport: {
      boot(node, bootstrap, listener) {
        const worker = new Worker(new URL("./challenge-node.mjs", import.meta.url), {
          workerData: { nodeId: node.id, bootstrap },
        });
        workers.set(node.id, worker);
        const port = { onmessage: null, close() {}, postMessage: (msg) => worker.postMessage(msg) };
        sw.request({
          type: "attach-port",
          portId: node.id,
          port,
          impairment: { linkUp: true, ...node.impairment },
        });
        let deliver = listener;
        worker.on("message", (msg) => {
          if (msg.type === "frame") port.onmessage({ data: msg });
          else if (msg.type === "event") deliver?.(msg.event);
          else if (msg.type === "exec-done") {
            execs.get(msg.id)?.(msg);
            execs.delete(msg.id);
          }
        });
        worker.on("error", (err) => deliver?.({ type: "error", nodeId: node.id, message: err.message }));
        return {
          post(msg) {
            worker.postMessage(msg);
            return true;
          },
          close() {
            deliver = null;
          },
        };
      },
      async fetchAsset(name) {
        const b = readFileSync(join(dir, "assets", name));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
    },
  });

  /** Runs a shell command on a node; never throws on a nonzero status. */
  const run = async (nodeId, command, { timeoutMs = 30_000 } = {}) => {
    const id = ++execId;
    const done = new Promise((r) => execs.set(id, r));
    workers.get(nodeId).postMessage({ type: "exec", id, command, timeoutMs });
    const { error, status, output } = await done;
    if (error) throw new Error(`${nodeId}: ${error}`);
    return { status, text: output.join("\n") };
  };

  return {
    manifest,
    run,
    /** Runs a command that must succeed and returns its output. */
    async ok(nodeId, command, options) {
      const r = await run(nodeId, command, options);
      assert.equal(r.status, 0, `${nodeId}: ${command}\n${r.text}`);
      return r.text;
    },
    /** Asserts that `text` contains the flag this challenge accepts. */
    assertFlag(text) {
      const flag = text.match(/FLAG\{[^}]*\}/)?.[0];
      assert.ok(flag, `no flag in: ${text.slice(-500)}`);
      const digest = createHash("sha256").update(flag).digest("hex");
      assert.equal(digest, manifest.flagSha256, "flag does not match flagSha256");
    },
    assertNoFlag(text) {
      assert.doesNotMatch(text, /FLAG\{/, "flag must not be available before the fix");
    },
  };
}
