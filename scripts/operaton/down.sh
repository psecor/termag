#!/usr/bin/env bash
# `make operaton-down`: stops `make operaton-up`'s engine and drops its
# database. The password file stays, so the next `operaton-up` reuses it.
set -euo pipefail
repo="$(cd "$(dirname "$0")/../.." && pwd)"
OPERATON_ADMIN_PASSWORD=unused docker compose -f "$repo/operaton/compose.yaml" down -v
