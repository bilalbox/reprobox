import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

/** A one-shot JDK tool starts a second JVM on the single emulated CPU. */
const JDK_TOOL = { timeoutMs: 90_000 };

test("08 the thread dump names both locks", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "08");

  assert.match(await lab.ok("app", "curl -sS --max-time 8 http://127.0.0.1:8080/stats"), /completedOrders=0/);
  const pid = (await lab.ok("app", "jps -l | awk '/order-service/ {print $1}'", JDK_TOOL)).trim();
  assert.match(pid, /^\d+$/);
  const dump = await lab.ok("app", `jstack ${pid} | sed -n '/Java-level deadlock/,$p'`, JDK_TOOL);
  const locks = [...new Set([...dump.matchAll(/com\.reprobox\.deadlock\.(\w+Lock)\b/g)].map((m) => m[1]))].sort();
  assert.equal(locks.length, 2, dump);
  lab.assertFlag(`FLAG{${locks.join("_")}}`);
});
