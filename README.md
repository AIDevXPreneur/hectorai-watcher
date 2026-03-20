# Hector PM2 Watcher

Lightweight server health monitor that tracks PM2 processes and system metrics (CPU, memory, disk). Sends data to the Hector Monitor backend API.

**Zero external dependencies** — uses only Node.js built-ins.

## What it monitors

- **PM2 processes** — restart/exit/stop events via PM2 pub.sock + uptime polling
- **PM2 error logs** — scans stderr for error patterns
- **CPU usage** — `/proc/stat` (Linux) or `top` (macOS)
- **Memory usage** — `/proc/meminfo` (Linux) or `vm_stat` (macOS)
- **Disk usage** — `df /`

## Setup

```bash
sudo bash setup.sh \
  --monitor-url "https://monitor.hectorai.live/api/server-health" \
  --tenant "Hector Production" \
  --server-category "dayparting_exec" \
  --server-name "dp-exec-1" \
  --no-systemd
```

### Uninstall

```bash
sudo bash uninstall.sh
```

## Data sent to backend

**Heartbeat (every 60s):** CPU%, memory%, disk%, PM2 process list, server hardware info

**Event (on alert):** PM2 restart/error/stop, health threshold breach
