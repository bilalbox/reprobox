#!/bin/sh
set -eu
root=/tmp/reprobox-tls
network=reprobox-tls
nginx_image=${REPROBOX_NGINX_IMAGE:-nginx:1.28-alpine}
curl_image=${REPROBOX_CURL_IMAGE:-curlimages/curl:8.17.0}

identity() {
    name=$1
    issuer=$2
    usage=$3
    openssl req -new -newkey rsa:2048 -nodes -subj "/CN=$name" \
        -keyout "$root/$name.key" -out "$root/$name.csr" 2>/dev/null
    printf 'subjectAltName=DNS:%s\nextendedKeyUsage=%s\n' "$name" "$usage" >"$root/$name.ext"
    openssl x509 -req -in "$root/$name.csr" -CA "$root/$issuer.crt" \
        -CAkey "$root/$issuer.key" -CAcreateserial -days 1 -sha256 \
        -extfile "$root/$name.ext" -out "$root/$name.crt" 2>/dev/null
}

config() {
    protocol=$1
    mode=$2
    cat >"$root/server/default.conf" <<CONFIG
server {
    listen 8443 ssl;
    server_name server;
    ssl_protocols $protocol;
    ssl_certificate /reprobox/server.crt;
    ssl_certificate_key /reprobox/server.key;
    ssl_client_certificate /reprobox/ca.crt;
    ssl_verify_client $mode;
    location / { return 200 "reprobox\n"; }
}
CONFIG
}

start() {
    umask 077
    mkdir "$root"
    mkdir "$root/server" "$root/client"
    for ca in ca wrong; do
        openssl req -x509 -newkey rsa:2048 -sha256 -days 1 -nodes \
            -subj "/CN=reprobox-$ca" -keyout "$root/$ca.key" \
            -out "$root/$ca.crt" 2>/dev/null
    done
    identity server ca serverAuth
    identity client ca clientAuth
    cp "$root/server.crt" "$root/server.key" "$root/ca.crt" "$root/server/"
    cp "$root/client.crt" "$root/client.key" "$root/ca.crt" "$root/wrong.crt" "$root/client/"
    chmod 755 "$root/client"
    chmod 644 "$root/client/"*.crt "$root/client/client.key"
    cat >"$root/server/nginx.conf" <<'CONFIG'
events {}
http { include /reprobox/default.conf; }
CONFIG
    config TLSv1.3 off
    docker network create --internal --opt com.docker.network.bridge.gateway_mode_ipv4=isolated "$network"
    docker run -d --name reprobox-server --network "$network" --network-alias server \
        --memory 256m --pids-limit 128 --mount "type=bind,src=$root/server,dst=/reprobox,readonly" \
        "$nginx_image" nginx -g 'daemon off;' -c /reprobox/nginx.conf
    docker run -d --name reprobox-client --network "$network" --network-alias client \
        --memory 128m --pids-limit 64 --cap-drop ALL --security-opt no-new-privileges \
        --mount "type=bind,src=$root/client,dst=/reprobox,readonly" \
        --entrypoint /bin/sh "$curl_image" -c 'sleep infinity'
}

mode() {
    case "$1" in TLSv1.2|TLSv1.3) ;; *) exit 2 ;; esac
    case "$2" in on|off) ;; *) exit 2 ;; esac
    cp "$root/server/default.conf" "$root/previous.conf"
    config "$1" "$2"
    if ! docker exec reprobox-server nginx -t -c /reprobox/nginx.conf; then
        cp "$root/previous.conf" "$root/server/default.conf"
        return 1
    fi
    docker exec reprobox-server nginx -c /reprobox/nginx.conf -s reload
}

request() {
    docker exec reprobox-client curl --silent --show-error --fail --max-time 4 "$@" https://server:8443/
}

case "${1:-}" in
    start) start ;;
    mode) [ "$#" -eq 3 ]; mode "$2" "$3" ;;
    test)
        for attempt in $(seq 1 20); do
            if request --cacert /reprobox/ca.crt --tlsv1.3 --tls-max 1.3; then break; fi
            [ "$attempt" -lt 20 ] || exit 1
            sleep 1
        done
        if request --cacert /reprobox/wrong.crt; then exit 1; fi
        mode TLSv1.2 on
        sleep 1
        if request --cacert /reprobox/ca.crt --tlsv1.2 --tls-max 1.2; then exit 1; fi
        request --cacert /reprobox/ca.crt --tlsv1.2 --tls-max 1.2 \
            --cert /reprobox/client.crt --key /reprobox/client.key
        if request --cacert /reprobox/ca.crt --tlsv1.3 --tls-max 1.3 \
            --cert /reprobox/client.crt --key /reprobox/client.key; then exit 1; fi
        docker exec reprobox-client sh -ec 'test ! -S /var/run/docker.sock; test -z "$(ip -4 route show default)"; test -z "$(ip -6 route show default)"'
        printf 'PASS TLS trust, protocol, mTLS, and client route checks\n'
        ;;
    *) echo 'usage: tls.sh start | mode TLSv1.2|TLSv1.3 on|off | test' >&2; exit 2 ;;
esac
