#!/bin/sh
set -eu

/opt/jdk-slim/bin/java \
  -XX:TieredStopAtLevel=1 \
  -XX:+UseSerialGC \
  -Xms32m -Xmx96m \
  -jar /tmp/challenge/billing-service.jar >/tmp/billing.log 2>&1 &

rm -f "$0"
