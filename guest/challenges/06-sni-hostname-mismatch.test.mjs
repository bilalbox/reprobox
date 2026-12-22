import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("06 the wrong certificate is served until server_name is fixed", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "06");

  const strict = "curl -sS --max-time 8 --cacert /opt/lab/certs/ca.crt https://api.lab.local/flag 2>&1";
  const before = await lab.run("client", strict);
  assert.equal(before.status, 60, before.text);

  // Shortcuts that skip the diagnosis do not reveal the flag.
  const insecure = "curl -skS --max-time 8 -H 'Host: api.internal.local' https://api.lab.local/flag 2>&1";
  lab.assertNoFlag(await lab.ok("client", insecure));
  const wrongName = "curl -skS --max-time 8 --resolve api.internal.local:443:10.0.1.2 https://api.internal.local/flag 2>&1";
  assert.match(await lab.ok("client", wrongName), /flag withheld/);
  const files = await lab.run("nginx", "grep -rlF 'FLAG{' /srv /etc/nginx /tmp /usr/local 2>/dev/null");
  assert.equal(files.text, "", "no plaintext flag on the unlocked node");

  await lab.ok("nginx", "sed -i 's/api.internal.local/api.lab.local/' /etc/nginx/nginx.conf && nginx -s reload && sleep 1");
  lab.assertFlag(await lab.ok("client", strict));
});
