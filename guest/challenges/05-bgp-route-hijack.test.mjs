import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("05 the rogue /25 wins until it is filtered", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "05");

  const get = "curl -sS --max-time 4 http://198.51.100.1/flag 2>&1";
  // Both sessions may still be converging just after the readiness probe.
  let text = "";
  for (let i = 0; i < 20 && !text.includes("wrong origin"); i++) {
    ({ text } = await lab.run("isp-edge", `${get}; sleep 1`));
  }
  assert.match(text, /wrong origin \(AS 65003\)/);

  await lab.ok(
    "isp-edge",
    "sed -i '/protocol bgp to_rogue/,/^}/s/import all;/import filter { if net ~ [ 198.51.100.0\\/24+ ] then reject; accept; };/' /etc/bird/bird.conf",
  );
  assert.match(await lab.ok("isp-edge", "birdc configure"), /Reconfigured/);
  text = "";
  for (let i = 0; i < 20 && !text.includes("FLAG{"); i++) {
    ({ text } = await lab.run("isp-edge", `${get}; sleep 1`));
  }
  lab.assertFlag(text);
});
