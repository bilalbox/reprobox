#!/bin/sh
set -eu

mkdir -p /etc/bird /run/bird

cat > /etc/bird/bird.conf <<'EOF'
router id 10.0.10.1;

protocol device {
  scan time 10;
}

protocol kernel {
  ipv4 {
    export all;
  };
}

protocol bgp to_origin {
  local 10.0.10.1 as 65001;
  neighbor 10.0.10.2 as 65002;
  ipv4 {
    import all;
    export none;
  };
}

protocol bgp to_rogue {
  local 10.0.20.1 as 65001;
  neighbor 10.0.20.2 as 65003;
  ipv4 {
    import all;
    export none;
  };
}
EOF

bird -c /etc/bird/bird.conf -s /run/bird/bird.ctl
rm -f "$0"
