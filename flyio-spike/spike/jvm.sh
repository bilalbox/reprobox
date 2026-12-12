#!/bin/sh
set -eu
[ "$#" -eq 2 ] || { echo "usage: jvm.sh /absolute/fixture.jar sha256" >&2; exit 2; }
fixture=$(realpath "$1")
fixture_digest=$2
[ "$(sha256sum "$fixture" | cut -d' ' -f1)" = "$fixture_digest" ]
chmod a+r "$fixture"
network=reprobox-jvm
curl_image=${REPROBOX_CURL_IMAGE:-curlimages/curl:8.17.0}

cleanup() {
    docker rm -f reprobox-jvm-17 reprobox-jvm-21 >/dev/null 2>&1 || true
    docker network rm "$network" >/dev/null 2>&1 || true
}
docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$network"
trap cleanup EXIT
for version in 17 21; do
    image="jvmlab-jdk$version:latest"
    docker image inspect --format '{{.Id}} {{.Size}}' "$image"
    node="reprobox-jvm-$version"
    docker run --pull never -d --name "$node" --network "$network" \
        --cap-drop ALL --security-opt no-new-privileges --user nobody \
        --memory 512m --pids-limit 128 \
        --mount "type=bind,src=$fixture,dst=/input.jar,readonly" \
        --entrypoint java "$image" -jar /input.jar
    for attempt in $(seq 1 20); do
        if output=$(docker run --pull never --rm --network "$network" "$curl_image" \
            --silent --fail --max-time 3 "http://$node:8080/") && [ "$output" = "JVM $version" ]; then
            printf '%s\n' "$output"
            break
        fi
        [ "$attempt" -lt 20 ] || exit 1
        sleep 1
    done
    docker exec "$node" jcmd -l
    docker exec "$node" jcmd 1 VM.version
    docker exec "$node" jstat -gc 1
    docker exec "$node" ps -p 1
    docker exec "$node" top -b -n 1 -p 1
done
