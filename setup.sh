#!/usr/bin/env bash
# =============================================================================
# Hector Monitor — One-command setup
#
# Usage:
#   bash setup.sh [OPTIONS]
#
# Options:
#   --api-key        <key>    Oppex API key          (required)
#   --service-key    <key>    Oppex service key       (required)
#   --tenant         <name>   Oppex tenant/org name   (required)
#   --server-name    <name>   Human-readable server label (default: hostname)
#   --install-dir    <path>   Where to install files  (default: /opt/hector-monitor)
#   --cpu-threshold  <n>      CPU alert threshold %   (default: 80)
#   --mem-threshold  <n>      Memory alert threshold %(default: 85)
#   --disk-threshold <n>      Disk alert threshold %  (default: 90)
#   --interval       <n>      Health check interval s (default: 60)
#   --breach-count   <n>      Breaches before alert   (default: 2)
#   --no-systemd              Skip systemd install (write .env only)
#   --help                    Show this help
#
# Examples:
#   # Minimal (required fields only):
#   bash setup.sh --api-key oCxLVSUAU9qY1uAXbPYPhujMyahvrWZT \
#                 --service-key my-service-key \
#                 --tenant my-company
#
#   # Full custom:
#   bash setup.sh --api-key oCxLVSUAU9qY1uAXbPYPhujMyahvrWZT \
#                 --service-key my-service-key \
#                 --tenant my-company \
#                 --server-name "prod-api-1" \
#                 --cpu-threshold 75 \
#                 --mem-threshold 80 \
#                 --interval 30
# =============================================================================
set -euo pipefail

# ── Defaults ──────────────────────────────────────────────────────────────────
MONITOR_API_URL=""
MONITOR_TENANT=""
MONITOR_SERVER_CATEGORY="unknown"
SERVER_NAME="$(hostname)"
INSTALL_DIR="/opt/hector-monitor"
CPU_THRESHOLD=80
MEMORY_THRESHOLD=85
DISK_THRESHOLD=90
HEALTH_CHECK_INTERVAL=60
BREACH_BEFORE_ALERT=2
SKIP_SYSTEMD=false

# ── Colours ───────────────────────────────────────────────────────────────────
GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; BOLD='\033[1m'; NC='\033[0m'
info()    { echo -e "${GREEN}[✔]${NC} $*"; }
warn()    { echo -e "${YELLOW}[!]${NC} $*"; }
error()   { echo -e "${RED}[✘]${NC} $*"; exit 1; }
heading() { echo -e "\n${BOLD}$*${NC}"; }

# ── Help ──────────────────────────────────────────────────────────────────────
usage() {
    grep '^#' "$0" | grep -v '#!/' | sed 's/^# \{0,1\}//'
    exit 0
}

# ── Parse arguments ───────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
    case "$1" in
        --monitor-url)    MONITOR_API_URL="$2";      shift 2 ;;
        --tenant)         MONITOR_TENANT="$2";       shift 2 ;;
        --server-category) MONITOR_SERVER_CATEGORY="$2"; shift 2 ;;
        --server-name)    SERVER_NAME="$2";          shift 2 ;;
        --install-dir)    INSTALL_DIR="$2";          shift 2 ;;
        --cpu-threshold)  CPU_THRESHOLD="$2";        shift 2 ;;
        --mem-threshold)  MEMORY_THRESHOLD="$2";     shift 2 ;;
        --disk-threshold) DISK_THRESHOLD="$2";       shift 2 ;;
        --interval)       HEALTH_CHECK_INTERVAL="$2";shift 2 ;;
        --breach-count)   BREACH_BEFORE_ALERT="$2";  shift 2 ;;
        --no-systemd)     SKIP_SYSTEMD=true;         shift   ;;
        --help|-h)        usage ;;
        *) error "Unknown option: $1. Run with --help for usage." ;;
    esac
done

# ── Validate required fields ──────────────────────────────────────────────────
[[ -z "$MONITOR_API_URL" ]]  && error "--monitor-url is required"
[[ -z "$MONITOR_TENANT" ]]   && error "--tenant is required"

# ── Checks ────────────────────────────────────────────────────────────────────
command -v node &>/dev/null || error "Node.js not found. Install it first (e.g. nvm install --lts)"
NODE_BIN="$(which node)"

if [[ "$SKIP_SYSTEMD" == false ]]; then
    [[ $EUID -ne 0 ]] && error "Run as root for systemd install: sudo bash setup.sh ..."
    command -v systemctl &>/dev/null || { warn "systemd not found — skipping service install"; SKIP_SYSTEMD=true; }
fi

# ── Summary ───────────────────────────────────────────────────────────────────
heading "Hector Monitor Setup"
echo "  Server name   : $SERVER_NAME"
echo "  Tenant        : $MONITOR_TENANT"
echo "  Category      : $MONITOR_SERVER_CATEGORY"
echo "  Monitor API   : $MONITOR_API_URL"
echo "  Install dir   : $INSTALL_DIR"
echo "  Node.js       : $NODE_BIN ($(node --version))"
echo "  Thresholds    : CPU ${CPU_THRESHOLD}% | Mem ${MEMORY_THRESHOLD}% | Disk ${DISK_THRESHOLD}%"
echo "  Health check  : every ${HEALTH_CHECK_INTERVAL}s, alert after ${BREACH_BEFORE_ALERT} breaches"
echo ""

# ── Create install directory ──────────────────────────────────────────────────
mkdir -p "$INSTALL_DIR"
info "Install directory ready: $INSTALL_DIR"

# ── Copy monitor.js ───────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cp "$SCRIPT_DIR/monitor.js" "$INSTALL_DIR/monitor.js"
cp "$SCRIPT_DIR/uninstall.sh" "$INSTALL_DIR/uninstall.sh"
chmod +x "$INSTALL_DIR/uninstall.sh"
info "Copied monitor.js + uninstall.sh → $INSTALL_DIR/"

# ── Write .env ────────────────────────────────────────────────────────────────
cat > "$INSTALL_DIR/.env" <<EOF
# Generated by setup.sh on $(date)
# To change settings, edit this file then: sudo systemctl restart hector-monitor

# ─── Monitor Backend API ─────────────────────────────────────────────────────
MONITOR_API_URL=${MONITOR_API_URL}
MONITOR_TENANT=${MONITOR_TENANT}
MONITOR_SERVER_CATEGORY=${MONITOR_SERVER_CATEGORY}

# ─── Server Identity ──────────────────────────────────────────────────────────
SERVER_NAME=${SERVER_NAME}

# ─── Thresholds (%) ───────────────────────────────────────────────────────────
CPU_THRESHOLD=${CPU_THRESHOLD}
MEMORY_THRESHOLD=${MEMORY_THRESHOLD}
DISK_THRESHOLD=${DISK_THRESHOLD}

# ─── Timing ───────────────────────────────────────────────────────────────────
HEALTH_CHECK_INTERVAL=${HEALTH_CHECK_INTERVAL}
BREACH_BEFORE_ALERT=${BREACH_BEFORE_ALERT}

# ─── Install Directory (used for auto-uninstall on deboard) ──────────────────
INSTALL_DIR=${INSTALL_DIR}
EOF

chmod 600 "$INSTALL_DIR/.env"
info "Created .env → $INSTALL_DIR/.env"

# ── Register with backend ────────────────────────────────────────────────────
heading "Registering server with backend"
REG_RESPONSE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "${MONITOR_API_URL}/heartbeat" \
  -H "Content-Type: application/json" \
  -d "{\"server_name\":\"${SERVER_NAME}\",\"category\":\"${MONITOR_SERVER_CATEGORY}\",\"tenant\":\"${MONITOR_TENANT}\",\"cpu_percent\":0,\"memory_percent\":0,\"disk_percent\":0,\"server_metadata\":{\"registered_via\":\"setup.sh\",\"registered_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"},\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  --connect-timeout 5 --max-time 10 2>/dev/null || echo "000")

if [[ "$REG_RESPONSE" == "200" ]]; then
    info "Server registered with backend: $SERVER_NAME ($MONITOR_SERVER_CATEGORY)"
else
    warn "Could not register with backend (HTTP $REG_RESPONSE). Server will register on first heartbeat."
fi

# ── Install systemd service ───────────────────────────────────────────────────
if [[ "$SKIP_SYSTEMD" == false ]]; then
    heading "Installing systemd service"

    # Detect the user who owns the install dir (or fall back to ubuntu/ec2-user)
    DEPLOY_USER="$(stat -c '%U' "$INSTALL_DIR" 2>/dev/null || echo 'ubuntu')"

    cat > /etc/systemd/system/hector-monitor.service <<EOF
[Unit]
Description=Hector Monitor — PM2 + Server Health Monitor
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${DEPLOY_USER}
Group=${DEPLOY_USER}
WorkingDirectory=${INSTALL_DIR}
EnvironmentFile=${INSTALL_DIR}/.env
ExecStart=${NODE_BIN} ${INSTALL_DIR}/monitor.js
Restart=always
RestartSec=5s
StandardOutput=journal
StandardError=journal
SyslogIdentifier=hector-monitor
MemoryMax=150M
Nice=19

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable hector-monitor
    systemctl restart hector-monitor

    sleep 2
    echo ""
    systemctl status hector-monitor --no-pager -l || true
    echo ""
    info "Hector Monitor is running as a systemd service."
    echo ""
    echo "  Useful commands:"
    echo "    sudo journalctl -u hector-monitor -f      # live logs"
    echo "    sudo systemctl status hector-monitor      # check status"
    echo "    sudo systemctl restart hector-monitor     # apply .env changes"
else
    heading "Starting via PM2"

    # Find pm2 binary
    PM2_BIN=""
    if command -v pm2 &>/dev/null; then
        PM2_BIN="$(which pm2)"
    elif [[ -f "$HOME/.nvm/versions/node/$(node -v)/bin/pm2" ]]; then
        PM2_BIN="$HOME/.nvm/versions/node/$(node -v)/bin/pm2"
    fi

    if [[ -n "$PM2_BIN" ]]; then
        # Stop existing instance if running
        $PM2_BIN delete hector-monitor 2>/dev/null || true

        # Start with PM2 (cwd set to install dir so .env is found)
        cd "$INSTALL_DIR"
        $PM2_BIN start monitor.js --name hector-monitor --cwd "$INSTALL_DIR"
        $PM2_BIN save

        echo ""
        $PM2_BIN status
        echo ""
        info "Hector Monitor started via PM2."
        echo ""
        echo "  Useful commands:"
        echo "    pm2 logs hector-monitor        # live logs"
        echo "    pm2 status                     # check status"
        echo "    pm2 restart hector-monitor     # restart"
    else
        warn "PM2 not found. Starting with node directly..."
        echo ""
        echo "  Install PM2 globally:  npm install -g pm2"
        echo "  Then run:              pm2 start $INSTALL_DIR/monitor.js --name hector-monitor"
        echo ""
        echo "  Or run manually:       cd $INSTALL_DIR && node monitor.js"
    fi
fi

echo ""
info "Setup complete!"
