import assert from "node:assert/strict";
import test from "node:test";
import { CHALLENGE_TIMEOUT_MS, startChallenge } from "../challenge-lab.mjs";

test("07 only the certificate signed by the lab CA is accepted", { timeout: CHALLENGE_TIMEOUT_MS }, async (t) => {
  const lab = await startChallenge(t, "07");

  const get = (cert) =>
    "curl -sS --max-time 8 --cacert /opt/lab/certs/ca.crt " +
    (cert ? `--cert /etc/client-certs/${cert}.crt --key /etc/client-certs/${cert}.key ` : "") +
    "https://mtls.lab.local/flag 2>&1";
  assert.match(await lab.ok("client", get(null)), /No required SSL certificate was sent/);
  lab.assertNoFlag(await lab.ok("client", get("dev-client")));
  lab.assertFlag(await lab.ok("client", get("service-client")));
});
