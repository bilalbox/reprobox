#!/bin/sh
set -eu
export DOCKER_TLS_CERTDIR=
unset DOCKER_HOST
limit=${REPROBOX_TTL_SECONDS:-1200}
case "$limit" in ''|*[!0-9]*) exit 2 ;; esac
[ "$limit" -ge 30 ] && [ "$limit" -le 3600 ] || exit 2
main_pid=$$
(sleep "$limit"; kill -TERM "$main_pid" 2>/dev/null || true) &
timer=$!
dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock &
engine=$!
finish() {
    kill "$timer" "$engine" 2>/dev/null || true
}
trap 'exit 0' TERM INT
trap finish EXIT
for attempt in $(seq 1 45); do
    if docker info --format '{{.CgroupVersion}}' >/dev/null 2>&1; then
        printf 'reprobox: dockerd ready\n'
        wait "$timer" || true
        exit 0
    fi
    kill -0 "$engine" 2>/dev/null || exit 1
    sleep 1
done
echo 'reprobox: Docker startup timed out' >&2
exit 1
