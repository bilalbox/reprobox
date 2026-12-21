#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCENARIO_DIR="$(dirname "$SCRIPT_DIR")"
BUILD_DIR="$(mktemp -d)"
trap 'rm -rf "$BUILD_DIR"' EXIT

javac --release 21 -d "$BUILD_DIR" \
  "$SCRIPT_DIR/com/reprobox/cpu/DigestWorker.java" \
  "$SCRIPT_DIR/com/reprobox/cpu/MetricsService.java"

mkdir -p "$SCENARIO_DIR/assets"
jar cfe "$SCENARIO_DIR/assets/metrics-service.jar" com.reprobox.cpu.MetricsService -C "$BUILD_DIR" .
ls -lh "$SCENARIO_DIR/assets/metrics-service.jar"
