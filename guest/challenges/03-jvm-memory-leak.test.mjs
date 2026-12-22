import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

/** A one-shot JDK tool starts a second JVM on the single emulated CPU. */
const JDK_TOOL = { timeoutMs: 90_000 };

test("03 the histogram names the leaking class", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "03");

  const pid = (await lab.ok("app", "jps -l | awk '/billing-service/ {print $1}'", JDK_TOOL)).trim();
  assert.match(pid, /^\d+$/);
  const instances = async () => {
    const text = await lab.ok("app", `jcmd ${pid} GC.class_histogram | grep com.reprobox`, JDK_TOOL);
    const row = text.match(/^\s*\d+:\s+(\d+)\s+\d+\s+com\.reprobox\.leak\.(\w+)/m);
    assert.ok(row, text);
    lab.assertFlag(`FLAG{${row[2]}}`);
    return Number(row[1]);
  };
  const first = await instances();
  assert.ok((await instances()) > first, "the instance count climbs");
  await lab.ok("app", `jstat -gcutil ${pid}`, JDK_TOOL);
});
