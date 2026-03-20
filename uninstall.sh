#!/usr/bin/env bash
# =============================================================================
# Hector Monitor — Uninstall
#
# Removes hector-monitor from the server completely:
#   • Stops and removes PM2 process
#   • Stops and removes systemd service (if exists)
#   • Deletes install directory (/opt/hector-monitor)
#
# Usage:
#   sudo bash uninstall.sh
#   sudo bash uninstall.sh --install-dir /custom/path
# =============================================================================
set -euo pipefail

INSTALL_DIR="/opt/hector-monitor"
PM2_NAME="hector-monitor"
SYSTEMD_SERVICE="hector-monitor"

# ── Parse arguments ──────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
    case "$1" in
        --install-dir) INSTALL_DIR="$2"; shift 2 ;;
        --help|-h)
            echo "Usage: sudo bash uninstall.sh [--install-dir /path]"
            exit 0 ;;
        *) echo "Unknown option: $1"; exit 1 ;;
    esac
done

# ── Colours ──────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; BOLD='\033[1m'; NC='\033[0m'
info()  { echo -e "${GREEN}[✔]${NC} $*"; }
warn()  { echo -e "${YELLOW}[!]${NC} $*"; }
error() { echo -e "${RED}[✘]${NC} $*"; }

echo -e "\n${BOLD}Hector Monitor — Uninstall${NC}\n"

# ── 1. Stop & remove PM2 process ────────────────────────────────────────────
PM2_BIN=""
if command -v pm2 &>/dev/null; then
    PM2_BIN="$(which pm2)"
elif [[ -f "$HOME/.nvm/versions/node/$(node -v 2>/dev/null)/bin/pm2" ]]; then
    PM2_BIN="$HOME/.nvm/versions/node/$(node -v)/bin/pm2"
fi

if [[ -n "$PM2_BIN" ]]; then
    if $PM2_BIN describe "$PM2_NAME" &>/dev/null; then
        $PM2_BIN delete "$PM2_NAME" 2>/dev/null || true
        $PM2_BIN save 2>/dev/null || true
        info "Removed PM2 process: $PM2_NAME"
    else
        warn "PM2 process '$PM2_NAME' not found — skipping"
    fi
else
    warn "PM2 not found — skipping PM2 cleanup"
fi

# ── 2. Stop & remove systemd service ────────────────────────────────────────
if [[ -f "/etc/systemd/system/${SYSTEMD_SERVICE}.service" ]]; then
    systemctl stop "$SYSTEMD_SERVICE" 2>/dev/null || true
    systemctl disable "$SYSTEMD_SERVICE" 2>/dev/null || true
    rm -f "/etc/systemd/system/${SYSTEMD_SERVICE}.service"
    systemctl daemon-reload 2>/dev/null || true
    info "Removed systemd service: $SYSTEMD_SERVICE"
else
    warn "Systemd service not found — skipping"
fi

# ── 3. Delete install directory ──────────────────────────────────────────────
if [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    info "Deleted install directory: $INSTALL_DIR"
else
    warn "Install directory not found: $INSTALL_DIR — skipping"
fi

echo ""
info "Hector Monitor fully removed from this server."
echo ""
