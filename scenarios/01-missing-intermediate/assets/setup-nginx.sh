#!/bin/sh
set -eu

mkdir -p /etc/nginx/certs /srv /var/log/nginx /run

# Create an Intermediate CA signed by the pre-baked Lab Root CA (/opt/lab/certs/ca.*)
openssl req -newkey rsa:2048 -nodes \
  -keyout /etc/nginx/certs/inter-ca.key \
  -out /tmp/inter-ca.csr \
  -subj "/CN=NetJvmLab-Intermediate-CA" 2>/dev/null

cat > /tmp/inter-ca.ext <<'EOF'
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
EOF

openssl x509 -req -in /tmp/inter-ca.csr \
  -CA /opt/lab/certs/ca.crt -CAkey /opt/lab/certs/ca.key -CAcreateserial \
  -out /etc/nginx/certs/inter-ca.crt -days 365 -extfile /tmp/inter-ca.ext 2>/dev/null

# Sign the leaf server cert using the Intermediate CA
openssl req -newkey rsa:2048 -nodes \
  -keyout /etc/nginx/certs/server.key \
  -out /tmp/server.csr \
  -subj "/CN=lab.local" 2>/dev/null

cat > /tmp/server.ext <<'EOF'
subjectAltName=DNS:lab.local,IP:10.0.1.2
extendedKeyUsage=serverAuth
EOF

openssl x509 -req -in /tmp/server.csr \
  -CA /etc/nginx/certs/inter-ca.crt -CAkey /etc/nginx/certs/inter-ca.key -CAcreateserial \
  -out /etc/nginx/certs/server.crt -days 365 -extfile /tmp/server.ext 2>/dev/null

# /flag is answered by a small checker that releases the flag only while strict
# verification of https://lab.local/ succeeds, so reading files on this node or
# using `curl -k` does not skip the exercise.
cat > /usr/local/sbin/flag-gate <<'GATE'
#!/bin/sh
cr=$(printf '\r')
while IFS= read -r line; do [ -n "${line%"$cr"}" ] || break; done
if env -u SSLKEYLOGFILE curl -s -o /dev/null --max-time 5 --cacert /opt/lab/certs/ca.crt \
  --resolve lab.local:443:127.0.0.1 https://lab.local/; then
  status="200 OK"
  body=$(printf %s RkxBR3t0bHNfY2hhaW5fbmVlZHNfaW50ZXJtZWRpYXRlfQ== | base64 -d)
else
  status="403 Forbidden"
  body="flag withheld: https://lab.local/ still fails strict certificate verification"
fi
printf 'HTTP/1.0 %s\r\nContent-Type: text/plain\r\n\r\n%s\n' "$status" "$body"
GATE
chmod 700 /usr/local/sbin/flag-gate
socat TCP-LISTEN:9000,bind=127.0.0.1,reuseaddr,fork EXEC:/usr/local/sbin/flag-gate >/dev/null 2>&1 &

cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
events {
  worker_connections 256;
}
http {
  server {
    listen 443 ssl;
    server_name lab.local;

    ssl_certificate /etc/nginx/certs/server.crt;
    ssl_certificate_key /etc/nginx/certs/server.key;

    location = /flag {
      proxy_pass http://127.0.0.1:9000;
    }

    location / {
      return 200 "nginx tls ok\n";
    }
  }
}
EOF

rm -f /tmp/inter-ca.csr /tmp/inter-ca.ext /tmp/server.csr /tmp/server.ext /opt/lab/certs/*.srl /etc/nginx/certs/*.srl
nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
rm -f "$0"
