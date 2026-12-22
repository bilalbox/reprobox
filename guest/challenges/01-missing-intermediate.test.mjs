import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("01 the chain is broken until the server sends the intermediate", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "01");

  const strict = "curl -sS --max-time 8 --cacert /opt/lab/certs/ca.crt https://lab.local/flag 2>&1";
  const before = await lab.run("client", strict);
  assert.equal(before.status, 60, before.text);

  // Shortcuts that skip the diagnosis do not reveal the flag.
  const insecure = await lab.ok("client", "curl -skS --max-time 8 https://lab.local/flag 2>&1");
  assert.match(insecure, /flag withheld/);
  lab.assertNoFlag(insecure);
  const files = await lab.run("nginx", "grep -rlF 'FLAG{' /srv /etc/nginx /tmp /usr/local 2>/dev/null");
  assert.equal(files.text, "", "no plaintext flag on the unlocked node");

  await lab.ok("nginx", "cat /etc/nginx/certs/server.crt /etc/nginx/certs/inter-ca.crt > /etc/nginx/certs/fullchain.crt");
  await lab.ok("nginx", "sed -i 's#certs/server.crt;#certs/fullchain.crt;#' /etc/nginx/nginx.conf && nginx -s reload && sleep 1");
  lab.assertFlag(await lab.ok("client", strict));
});
