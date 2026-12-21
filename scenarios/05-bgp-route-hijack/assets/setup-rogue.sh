#!/bin/sh
set -eu

mkdir -p /srv /var/log/nginx /run /etc/bird /run/bird

printf "ok\n" > /srv/health.txt
printf "wrong origin (AS 65003)\n" > /srv/decoy.txt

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
      return 403 "wrong origin (AS 65003)\n";
    }
  }
}
EOF

nginx -s reload 2>/dev/null || nginx >/tmp/nginx.log 2>&1 &

cat > /etc/bird/bird.conf <<'EOF'
router id 10.0.20.2;

protocol device {
  scan time 10;
}

protocol static {
  ipv4;
  route 198.51.100.0/25 blackhole;
}

protocol bgp to_isp {
  local 10.0.20.2 as 65003;
  neighbor 10.0.20.1 as 65001;
  ipv4 {
    import none;
    export where source = RTS_STATIC;
  };
}
EOF

bird -c /etc/bird/bird.conf -s /run/bird/bird.ctl
rm -f "$0"
