# Repo-Local Challenge Scenarios

Each directory under `scenarios/<nn>-<slug>/` defines a self-contained challenge bundled directly into the app by Vite (`src/challenges/loader.ts`):

```text
scenarios/<nn>-<slug>/
  scenario.json    # Manifest (id, order, track, nodes, flagSha256, hints, walkthrough)
  assets/          # Files uploaded automatically via uart3 on boot (setup scripts, configs, .jar)
  src/             # Optional Java sources + build.sh to produce assets/*.jar
```

## Adding a Scenario

1. Create `scenarios/<nn>-<slug>/scenario.json` matching `ChallengeScenario` in `src/challenges/types.ts`.
2. Put any scripts, configs, or pre-built `.jar` files in `assets/` (kept under 16 MiB per file).
3. Compute `flagSha256` with `printf "FLAG{your_flag}" | sha256sum`.
4. Add `guest/challenges/<nn>-<slug>.test.mjs`. It should show the symptom, apply the walkthrough's fix and pass the result to `lab.assertFlag`. `npm test` fails if this file is missing.
5. Run the checks:

   ```sh
   npm test                                                # manifest contract
   node --test guest/challenges/<nn>-<slug>.test.mjs       # plays the challenge in real VMs; needs guest images
   npm run build && npm run typecheck
   ```

## Node fields

| Field | Meaning |
|---|---|
| `ip`, `vlanId` | Address and segment. VLAN 1 is untagged on `eth0`; any other VLAN uses `eth0.<vlanId>`. Nodes only reach each other on a shared VLAN. |
| `requires` | Guest commands that setup, the probe or the walkthrough use. Checked right after boot, so a cached image that is too old fails with a clear message. If a command is new, add its package to `guest/Dockerfile.rootfs` and publish the image **before** deploying the scenario. |
| `uploads`, `setupCommands` | Assets copied to the guest, then commands joined with `&&`. Any nonzero status fails the level. |
| `readiness` | Probe polled inside the guest before the terminal is handed over: `{ "kind": "tcp-listen", "port": 443 }` or `{ "kind": "http", "url": "http://127.0.0.1/health", "expectBody": "ok" }`, with an optional `deadlineMs` (default 30 s; allow 120 s for a JVM). Check that the service is up, not that the learner has fixed it. |
| `impairment` | Link settings such as `mtuClamp`, `latencyMs` or `dropPct`. |
| `terminalLocked` | No shell for the learner. `defaultNodeId` must not be locked. |

## Protecting the flag

Keep the flag on a `terminalLocked` node when you can. If the learner has a shell on the server, do not store the flag in a file or in the server configuration. Levels 01 and 06 proxy `/flag` to a small `flag-gate` script that checks the repair first (see their `setup-nginx.sh`). This stops shortcuts, not a determined reader: the manifests and assets are public.
