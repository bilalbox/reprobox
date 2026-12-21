#!/bin/sh
set -eu

mkdir -p /srv /var/log/nginx /run

printf "ok\n" > /srv/health.txt
printf "FLAG{lpm_policy_route_table_200}\n" > /srv/flag.txt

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
      if ($server_addr != "10.0.20.2") {
        return 404;
      }
      default_type text/plain;
      alias /srv/flag.txt;
    }
  }
}
EOF

nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &
rm -f "$0"
