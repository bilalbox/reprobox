#!/bin/sh
set -eu

/opt/jdk-slim/bin/java \
  -XX:TieredStopAtLevel=1 \
  -XX:+UseSerialGC \
  -Xms24m -Xmx64m \
  -jar /tmp/challenge/order-service.jar >/tmp/order.log 2>&1 &

rm -f "$0"
