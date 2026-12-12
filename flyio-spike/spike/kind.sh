#!/bin/sh
set -eu
[ "$#" -eq 3 ] || { echo 'usage: kind.sh PATH_TO_KIND PATH_TO_KUBECTL PINNED_NODE_IMAGE' >&2; exit 2; }
[ -c /dev/kmsg ] || { echo 'kind requires the guest /dev/kmsg device. See README.md.' >&2; exit 1; }
kind=$1
kubectl=$2
node_image=$3
case "$node_image" in *@sha256:*) ;; *) echo 'pin the kind node image by digest' >&2; exit 2 ;; esac
nginx_image=${REPROBOX_NGINX_IMAGE:-nginx:1.28-alpine}
curl_image=${REPROBOX_CURL_IMAGE:-curlimages/curl:8.17.0}
for image in "$node_image" "$nginx_image" "$curl_image"; do
    docker image inspect --format '{{.Id}} {{.Size}}' "$image"
done
workdir=$(mktemp -d)
export KUBECONFIG="$workdir/kubeconfig"
export KIND_EXPERIMENTAL_PROVIDER=docker
export KIND_EXPERIMENTAL_DOCKER_NETWORK=reprobox-kind
name=reprobox
control="$name-control-plane"
worker="$name-worker"
anchor="$name-dns"
pod_subnet=10.244.0.0/16
bridge=
rule_installed=no

bridge_rule() {
    iptables "$1" DOCKER-USER -i "$bridge" -o "$bridge" \
        -s "$pod_subnet" -d "$pod_subnet" -j ACCEPT
}

cleanup() {
    result=$?
    trap - EXIT
    if [ "$rule_installed" = yes ]; then bridge_rule -D || result=1; fi
    if ! "$kind" delete cluster --name "$name"; then
        # Docker can time out before the nested node exits.
        sleep 3
        "$kind" delete cluster --name "$name" || result=1
    fi
    if docker container inspect "$anchor" >/dev/null 2>&1; then
        docker rm -f "$anchor" >/dev/null || result=1
    fi
    docker network rm "$KIND_EXPERIMENTAL_DOCKER_NETWORK" >/dev/null || result=1
    rm -rf -- "$workdir"
    if [ "$result" -ne 0 ]; then
        echo 'Kubernetes probe or cleanup failed. See the diagnostics above.' >&2
    fi
    exit "$result"
}
started_at=$(date +%s)
network_id=$(docker network create --internal "$KIND_EXPERIMENTAL_DOCKER_NETWORK")
trap cleanup EXIT
# kindnet routes pod addresses across the internal bridge. Docker's default
# bridge rules drop those packets because they are outside the bridge subnet.
bridge="br-$(printf %.12s "$network_id")"
bridge_rule -I
rule_installed=yes
docker run --pull never -d --name "$anchor" --network "$KIND_EXPERIMENTAL_DOCKER_NETWORK" \
    --network-alias host.docker.internal --entrypoint /bin/sleep "$node_image" infinity
cat >"$workdir/cluster.yaml" <<CONFIG
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  podSubnet: $pod_subnet
nodes:
- role: control-plane
- role: worker
CONFIG
if ! "$kind" create cluster --retain --name "$name" --image "$node_image" \
    --config "$workdir/cluster.yaml" >"$workdir/create.log" 2>&1; then
    cat "$workdir/create.log"
    if ! grep -q 'failed to get api server port' "$workdir/create.log"; then
        for node in "$control" "$worker"; do
            docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.Error}}' "$node" || true
            docker logs --tail 12 "$node" || true
            docker exec "$node" journalctl --no-pager -u containerd -u kubelet -n 35 || true
            docker exec "$node" crictl ps -a || true
        done
        exit 1
    fi
    docker exec "$control" cat /etc/kubernetes/admin.conf >"$KUBECONFIG"
    address=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$control")
    cluster=$("$kubectl" config view --minify -o jsonpath='{.clusters[0].name}')
    "$kubectl" config set-cluster "$cluster" --server="https://$address:6443"
fi
for node in "$control" "$worker"; do
    docker exec "$node" sh -ec 'test -z "$(ip -4 route show default)"; test -z "$(ip -6 route show default)"'
done
"$kubectl" wait --for=condition=Ready nodes --all --timeout=180s
docker image save --platform linux/amd64 -o "$workdir/images.tar" "$nginx_image" "$curl_image"
"$kind" load image-archive "$workdir/images.tar" --name "$name"
cat >"$workdir/workload.yaml" <<CONFIG
apiVersion: v1
kind: Pod
metadata:
  name: nginx
  labels:
    app: reprobox-nginx
spec:
  nodeName: $worker
  containers:
  - name: nginx
    image: $nginx_image
    imagePullPolicy: Never
---
apiVersion: v1
kind: Service
metadata:
  name: nginx
spec:
  selector:
    app: reprobox-nginx
  ports:
  - port: 80
---
apiVersion: v1
kind: Pod
metadata:
  name: client
spec:
  nodeName: $control
  tolerations:
  - key: node-role.kubernetes.io/control-plane
    operator: Exists
    effect: NoSchedule
  containers:
  - name: client
    image: $curl_image
    imagePullPolicy: Never
    command: ["/bin/sh", "-c", "sleep infinity"]
CONFIG
"$kubectl" apply -f "$workdir/workload.yaml"
"$kubectl" wait --for=condition=Ready pod nginx client --timeout=90s
"$kubectl" get nodes,pods -o wide
for attempt in $(seq 1 10); do
    if "$kubectl" exec client -- curl --silent --fail --max-time 3 http://nginx/ >/dev/null; then
        echo 'PASS two-node Kubernetes Service from a peer pod'
        printf 'kind probe ready after %s seconds with images staged\n' "$(( $(date +%s) - started_at ))"
        exit 0
    fi
    sleep 1
done
exit 1
