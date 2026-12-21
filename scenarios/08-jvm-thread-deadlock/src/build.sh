#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCENARIO_DIR="$(dirname "$SCRIPT_DIR")"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

javac --release 21 -d "$BUILD_DIR" \
  "$SCRIPT_DIR/com/reprobox/deadlock/InventoryLock.java" \
  "$SCRIPT_DIR/com/reprobox/deadlock/LedgerLock.java" \
  "$SCRIPT_DIR/com/reprobox/deadlock/OrderService.java"

mkdir -p "$SCENARIO_DIR/assets"
jar cfe "$SCENARIO_DIR/assets/order-service.jar" com.reprobox.deadlock.OrderService -C "$BUILD_DIR" .
ls -lh "$SCENARIO_DIR/assets/order-service.jar"
