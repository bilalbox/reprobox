#!/bin/sh
set -eu

mkdir -p /etc/nginx/certs /srv /var/log/nginx /run

# Generate portal.lab.local leaf cert (default_server)
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /etc/nginx/certs/portal.key \
  -out /tmp/portal.csr \
  -subj "/CN=portal.lab.local" 2>/dev/null

cat > /tmp/portal.ext <<'EOF'
subjectAltName=DNS:portal.lab.local
extendedKeyUsage=serverAuth
EOF

openssl x509 -req -in /tmp/portal.csr \
  -CA /opt/lab/certs/ca.crt -CAkey /opt/lab/certs/ca.key -CAcreateserial \
  -out /etc/nginx/certs/portal.crt -days 365 -extfile /tmp/portal.ext 2>/dev/null

# Generate api.lab.local leaf cert (intended for api.lab.local vhost)
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /etc/nginx/certs/api.key \
  -out /tmp/api.csr \
  -subj "/CN=api.lab.local" 2>/dev/null

cat > /tmp/api.ext <<'EOF'
subjectAltName=DNS:api.lab.local
extendedKeyUsage=serverAuth
EOF

openssl x509 -req -in /tmp/api.csr \
  -CA /opt/lab/certs/ca.crt -CAkey /opt/lab/certs/ca.key -CAcreateserial \
  -out /etc/nginx/certs/api.crt -days 365 -extfile /tmp/api.ext 2>/dev/null

printf "FLAG{sni_selects_the_right_cert}\n" > /srv/flag.txt

cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
events {
  worker_connections 256;
}
http {
  server {
    listen 443 ssl default_server;
    server_name portal.lab.local;

    ssl_certificate /etc/nginx/certs/portal.crt;
    ssl_certificate_key /etc/nginx/certs/portal.key;

    location = /flag {
      return 404 "wrong virtual host: portal.lab.local\n";
    }

    location / {
      return 200 "portal ok\n";
    }
  }

  server {
    listen 443 ssl;
    server_name api.internal.local;

    ssl_certificate /etc/nginx/certs/api.crt;
    ssl_certificate_key /etc/nginx/certs/api.key;

    location = /flag {
      default_type text/plain;
      alias /srv/flag.txt;
    }

    location / {
      return 200 "api ok\n";
    }
  }
}
EOF

rm -f /tmp/portal.csr /tmp/portal.ext /tmp/api.csr /tmp/api.ext /opt/lab/certs/*.srl /etc/nginx/certs/*.srl
nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
rm -f "$0"
