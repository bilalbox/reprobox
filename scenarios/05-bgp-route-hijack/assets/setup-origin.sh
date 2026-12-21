#!/bin/sh
set -eu

mkdir -p /srv /var/log/nginx /run /etc/bird /run/bird

printf "ok\n" > /srv/health.txt
printf "FLAG{bgp_subprefix_hijack_filtered}\n" > /srv/flag.txt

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

cat > /etc/bird/bird.conf <<'EOF'
router id 10.0.10.2;

protocol device {
  scan time 10;
}

protocol static {
  ipv4;
  route 198.51.100.0/24 blackhole;
}

protocol bgp to_isp {
  local 10.0.10.2 as 65002;
  neighbor 10.0.10.1 as 65001;
  ipv4 {
    import none;
    export where source = RTS_STATIC;
  };
}
EOF

bird -c /etc/bird/bird.conf -s /run/bird/bird.ctl
rm -f "$0"
