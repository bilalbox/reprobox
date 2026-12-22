import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("02 large responses stall until the client lowers its MTU", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "02");

  assert.equal(await lab.ok("client", "curl -sS --max-time 8 http://10.0.1.2/health"), "ok");
  const before = await lab.run("client", "curl -sS --max-time 6 http://10.0.1.2/flag 2>&1");
  assert.equal(before.status, 28, "the download times out");
  lab.assertNoFlag(before.text);

  assert.equal((await lab.run("client", "ping -M do -c1 -W3 -s 1172 10.0.1.2 >/dev/null")).status, 0);
  assert.equal((await lab.run("client", "ping -M do -c1 -W3 -s 1173 10.0.1.2 >/dev/null")).status, 1);

  await lab.ok("client", "ip link set dev eth0 mtu 1200");
  lab.assertFlag(await lab.ok("client", "curl -sS --max-time 20 http://10.0.1.2/flag | tail -n 5"));
});
