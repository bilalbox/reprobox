#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCENARIO_DIR="$(dirname "$SCRIPT_DIR")"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

javac --release 21 -d "$BUILD_DIR" \
  "$SCRIPT_DIR/com/reprobox/leak/InvoiceCacheEntry.java" \
  "$SCRIPT_DIR/com/reprobox/leak/BillingService.java"

mkdir -p "$SCENARIO_DIR/assets"
jar cfe "$SCENARIO_DIR/assets/billing-service.jar" com.reprobox.leak.BillingService -C "$BUILD_DIR" .
ls -lh "$SCENARIO_DIR/assets/billing-service.jar"
