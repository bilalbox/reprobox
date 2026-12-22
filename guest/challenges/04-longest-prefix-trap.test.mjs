import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("04 the policy route hides the server until it is removed", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "04");

  assert.equal(await lab.ok("client", "curl -sS --max-time 8 http://10.0.20.10/health"), "ok");
  const before = await lab.run("client", "curl -sS --max-time 6 http://10.0.20.2/flag 2>&1");
  assert.notEqual(before.status, 0);
  assert.match(await lab.ok("client", "ip route get 10.0.20.2"), /via 10\.0\.10\.99 .*table 200/);
  lab.assertNoFlag(await lab.ok("client", "curl -sS --max-time 8 http://10.0.20.10/flag"));

  await lab.ok("client", "ip rule del priority 100");
  lab.assertFlag(await lab.ok("client", "curl -sS --max-time 8 http://10.0.20.2/flag"));
});
