import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

/** A one-shot JDK tool starts a second JVM on the single emulated CPU. */
const JDK_TOOL = { timeoutMs: 90_000 };
/** Starting a recording loads the whole JFR runtime in the busy service. */
const JFR = { timeoutMs: 120_000 };

test("09 a flight recording names the hot method", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "09");

  const pid = (await lab.ok("app", "jps -l | awk '/metrics-service/ {print $1}'", JDK_TOOL)).trim();
  assert.match(pid, /^\d+$/);
  await lab.ok("app", `jcmd ${pid} JFR.start duration=5s filename=/tmp/cpu.jfr`, JFR);
  await lab.ok("app", "sleep 6; test -s /tmp/cpu.jfr");
  const top = await lab.ok(
    "app",
    "jfr print --events jdk.ExecutionSample /tmp/cpu.jfr | grep -oE 'com\\.reprobox\\.cpu\\.DigestWorker\\.[A-Za-z]+|DigestWorker\\.[A-Za-z]+' | sort | uniq -c | sort -rn",
    JFR,
  );
  const counts = {};
  for (const [, n, method] of top.matchAll(/^\s*(\d+)\s+\S*DigestWorker\.(\w+)/gm)) counts[method] = Number(n);
  assert.ok(counts.recomputeDigest > 0, top);
  lab.assertFlag("FLAG{recomputeDigest}");
});
