#!/bin/sh
set -eu

mkdir -p /etc/nginx/certs /srv /var/log/nginx /run

openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /etc/nginx/certs/mtls.key \
  -out /tmp/mtls.csr \
  -subj "/CN=mtls.lab.local" 2>/dev/null

cat > /tmp/mtls.ext <<'EOF'
subjectAltName=DNS:mtls.lab.local,IP:10.0.1.2
extendedKeyUsage=serverAuth
EOF

openssl x509 -req -in /tmp/mtls.csr \
  -CA /opt/lab/certs/ca.crt -CAkey /opt/lab/certs/ca.key -CAcreateserial \
  -out /etc/nginx/certs/mtls.crt -days 365 -extfile /tmp/mtls.ext 2>/dev/null

printf "FLAG{mtls_requires_trusted_client_cert}\n" > /srv/flag.txt

cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
events {
  worker_connections 256;
}
http {
  server {
    listen 443 ssl;
    server_name mtls.lab.local;

    ssl_certificate /etc/nginx/certs/mtls.crt;
    ssl_certificate_key /etc/nginx/certs/mtls.key;

    ssl_client_certificate /opt/lab/certs/ca.crt;
    ssl_verify_client on;

    location = /flag {
      default_type text/plain;
      alias /srv/flag.txt;
    }

    location / {
      return 200 "mtls ok\n";
    }
  }
}
EOF

rm -f /tmp/mtls.csr /tmp/mtls.ext /opt/lab/certs/*.srl
nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
rm -f "$0"
