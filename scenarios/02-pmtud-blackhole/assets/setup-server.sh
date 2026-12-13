#!/bin/sh
set -eu

mkdir -p /srv /var/log/nginx /run

printf "ok\n" > /srv/health.txt

# Generate ~48 KB of diagnostic padding so /flag requires multiple full-MTU TCP segments
: > /srv/flag.txt
i=1
while [ "$i" -le 720 ]; do
  printf "diag-segment-%04d: packet-stream-padding-0123456789abcdef0123456789abcdef\n" "$i" >> /srv/flag.txt
  i=$((i + 1))
done
printf "\nFLAG{pmtud_blackhole_mtu_1200}\n" >> /srv/flag.txt

cat > /etc/nginx/nginx.conf <<'EOF'
worker_processes 1;
events {
  worker_connections 256;
}
http {
  server {
    listen 80;
    server_name _;

    location = /health {
      default_type text/plain;
      alias /srv/health.txt;
    }

    location = /flag {
      default_type text/plain;
      alias /srv/flag.txt;
    }
  }
}
EOF

nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
rm -f "$0"
