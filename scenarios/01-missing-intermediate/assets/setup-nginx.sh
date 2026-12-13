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

printf "FLAG{tls_chain_needs_intermediate}\n" > /srv/flag.txt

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
      default_type text/plain;
      alias /srv/flag.txt;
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
