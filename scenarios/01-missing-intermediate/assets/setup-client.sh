#!/bin/sh
set -eu

if ! grep -q "lab.local" /etc/hosts 2>/dev/null; then
  printf "10.0.1.2 lab.local\n" >> /etc/hosts
fi

rm -f "$0"
