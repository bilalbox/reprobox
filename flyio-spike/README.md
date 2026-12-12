# reprobox

A private Fly.io spike for disposable TLS, JVM, and Kubernetes workspaces. The Fly runner packages a guest Docker daemon and fixed smoke probes. A separate loopback-only Go console relays an authenticated browser session to a fixed TLS client container through Fly SSH. This is an operator tool for trusted fixtures. The spike uses zero public lab ports and creates no persistent Fly volumes.

## Run the TLS slice

From an authenticated operator shell, build a tagged runner image in the dedicated Fly app. The checked-in `fly.toml` is for the spike app. Use a dedicated Fly app and custom private network if reproducing this in another organization.

```sh
flyctl deploy --build-only --remote-only --push --image-label tls-probe
flyctl machine run registry.fly.io/reprobox-spike-23p:tls-probe \
  --app reprobox-spike-23p --region sin --vm-cpus 2 --vm-memory 4096 \
  --rm --restart no --env REPROBOX_TTL_SECONDS=1200
```

Set `REPROBOX_MACHINE` to the returned Machine ID. These commands run in the temporary guest.

```sh
flyctl ssh console --app reprobox-spike-23p --machine "$REPROBOX_MACHINE" \
  --command 'sh -ec "/opt/reprobox/tls.sh start; /opt/reprobox/tls.sh test"'
```

On the operator's machine, set `REPROBOX_CONSOLE_PASSWORD` to a fresh random value of at least 24 characters and run the private console. Point `--fly` at the installed executable if it is outside PATH. Navigate to `http://127.0.0.1:17878` and sign in with username `reprobox` and that password.

```sh
go run -buildvcs=false ./cmd/console --app reprobox-spike-23p --machine "$REPROBOX_MACHINE"
```

Try `curl -fsS --cacert /reprobox/ca.crt --cert /reprobox/client.crt --key /reprobox/client.key https://server:8443/` from the console after the smoke test. The shell is restricted to the curl container user. The console has a fixed PTY size and reconnect opens a new shell. It depends on Linux `script`, `stty`, and the operator's Fly credentials. Closing it ends the browser relay.

After testing, stop only the Machine created by the command. It is configured for automatic removal. A guest timer also exits it after the specified lifetime.

```sh
flyctl machine stop "$REPROBOX_MACHINE" --app reprobox-spike-23p
flyctl machine list --app reprobox-spike-23p
```

## Additional probes

- `spike/jvm.sh` expects the two existing JVMLab images loaded under `jvmlab-jdk17:latest` and `jvmlab-jdk21:latest`, plus the curl image. Build the sample fixture from `spike/Probe.java` with `javac --release 17` and use `jar --create --main-class Probe`; send the fixture and its SHA-256 to the script inside the guest. The script asserts both versions over the private bridge and runs diagnostics as the container user.
- `spike/kind.sh` expects kind, kubectl, a digest-pinned kind node image, and local Nginx and curl images. It configures a Docker internal network, brings up two nodes, loads the workload images, and checks access through a Kubernetes Service from a separately scheduled client pod. Clean-room Cilium qualification remains in DART's existing `tools/qualify_kind.py`.
- `spike/boot.sh` uses Docker’s stock DinD entrypoint. Use Fly Pilot for the Kubernetes probe so Docker gets cgroup v2.

### Reproduce the Kubernetes probe

Launch the Pilot runner with disk-backed scratch at `/var/lib/docker`. The pinned image is the tested base runner. Upload the current probe separately so changes to the script are exercised.

```sh
flyctl machine run --machine-config spike/pilot-scratch.json \
  --app reprobox-spike-23p --region sin --vm-cpus 4 --vm-memory 8192 --rm --restart no
flyctl ssh sftp put spike/kind.sh /var/tmp/kind-probe.sh \
  --app reprobox-spike-23p --machine "$REPROBOX_MACHINE" --container runner
```

Stage kind v0.33.0 and DART’s kubectl as `/var/tmp/kind` and `/var/tmp/kubectl` with executable permissions. Inside the disposable runner, using `flyctl ssh console` with `--container runner`, expose the guest kernel-message device and stage the fixtures.

```sh
test -c /dev/kmsg || mknod -m 600 /dev/kmsg c 1 11
node_image=kindest/node@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed
docker pull "$node_image"
docker pull nginx:1.28-alpine
docker pull curlimages/curl:8.17.0
sh /var/tmp/kind-probe.sh /var/tmp/kind /var/tmp/kubectl "$node_image"
```

The probe applies a forwarding rule scoped to pod addresses on the same lab bridge. It removes the rule and deletes the cluster on exit. See [SPIKE.md](SPIKE.md) for the cross-node verdict and the separate DART Cilium qualification.

For the DART qualification, use a fresh Pilot runner and stage the verified `lab-packs/cka-cilium-amd64` directory and DART’s `tools/qualify_kind.py`, `tools/policy_lab.py`, and `tools/stage_lab_pack.py`. Check `df -h / /var/lib/docker` before importing. Pilot mounted the Docker directory on the same ext4 device that backs the runner’s writable root. With the same kind image and Helm v3.17.3 on the remote PATH, run this from the staged DART directory.

```sh
python3 -u tools/qualify_kind.py lab-packs/cka-cilium-amd64 --kind /var/tmp/kind
```

DART’s qualification manages its own cluster and bridge. It exercises Cilium’s unrestricted, seeded, repaired and reset phases with the original grader deadlines.

## Verify the console

`go test -buildvcs=false ./...` checks HTTP authentication, loopback host validation, and terminal Origin enforcement. With Playwright available on Node's module path, `node tests/browser.cjs` checks an authenticated terminal, an mTLS request, disconnect, and reconnect against the running console. Use the console password in the test process environment. Run `sh -n` on the three `spike/*.sh` scripts after editing them.

See [SPIKE.md](SPIKE.md) for live evidence and gaps.
