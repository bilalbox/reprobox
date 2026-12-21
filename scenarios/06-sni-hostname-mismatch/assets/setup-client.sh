#!/bin/sh
set -eu

if ! grep -q "api.lab.local" /etc/hosts 2>/dev/null; then
  printf "10.0.1.2 portal.lab.local api.lab.local\n" >> /etc/hosts
fi

rm -f "$0"
