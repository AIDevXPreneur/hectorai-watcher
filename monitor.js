'use strict';

/**
 * Hector Monitor — Zero external dependencies.
 * Uses only Node.js built-ins: https, os, fs, child_process, net.
 *
 * Monitors:
 *   • PM2 process events (restart / exit / stop) via PM2 bus socket
 *   • CPU usage  (/proc/stat on Linux | top -l 2 on macOS)
 *   • Memory     (vm_stat on macOS for real app memory | /proc/meminfo on Linux)
 *   • Disk       (df shell command)
 */

const https = require('https');
const http = require('http');
const os = require('os');
const fs = require('fs');
const { exec } = require('child_process');
const net = require('net');

// ─── Minimal .env loader (no dotenv package needed) ──────────────────────────
(function loadEnv() {
    try {
        const raw = fs.readFileSync('.env', 'utf8');
        for (const line of raw.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const idx = trimmed.indexOf('=');
            if (idx === -1) continue;
            const key = trimmed.slice(0, idx).trim();
            const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
            if (key && !(key in process.env)) process.env[key] = val;
        }
    } catch (_) { /* .env is optional */ }
})();
// ─────────────────────────────────────────────────────────────────────────────


// ─── CONFIG ──────────────────────────────────────────────────────────────────
const SERVER_NAME = process.env.SERVER_NAME || os.hostname();

const THRESHOLDS = {
    cpu: parseInt(process.env.CPU_THRESHOLD) || 80,
    memory: parseInt(process.env.MEMORY_THRESHOLD) || 85,
    disk: parseInt(process.env.DISK_THRESHOLD) || 90,
};

const HEALTH_INTERVAL_MS = (parseInt(process.env.HEALTH_CHECK_INTERVAL) || 60) * 1000;
const BREACH_BEFORE_ALERT = parseInt(process.env.BREACH_BEFORE_ALERT) || 2;

// ─── Monitor Backend API config ─────────────────────────────────────────────
const MONITOR_API_URL = process.env.MONITOR_API_URL || '';   // e.g. 'http://localhost:5001/api/server-health'
const MONITOR_TENANT = process.env.MONITOR_TENANT || SERVER_NAME;
const MONITOR_SERVER_CATEGORY = process.env.MONITOR_SERVER_CATEGORY || 'unknown';
// ─────────────────────────────────────────────────────────────────────────────


// ─── MONITOR BACKEND API CLIENT ─────────────────────────────────────────────
/**
 * POST data to the Hector Monitor backend API.
 * Non-blocking, fire-and-forget with error logging.
 */
async function sendToMonitor(endpoint, data) {
    if (!MONITOR_API_URL) return;

    const body = JSON.stringify({
        server_name: SERVER_NAME,
        category: MONITOR_SERVER_CATEGORY,
        tenant: MONITOR_TENANT,
        timestamp: new Date().toISOString(),
        ...data,
    });

    try {
        const url = new URL(MONITOR_API_URL + endpoint);
        const mod = url.protocol === 'https:' ? https : http;

        const req = mod.request({
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body),
            },
            timeout: 5000,
        }, (res) => {
            let d = '';
            res.on('data', c => { d += c; });
            res.on('end', () => {
                if (res.statusCode === 410) {
                    try {
                        const parsed = JSON.parse(d);
                        if (parsed.action === 'uninstall') {
                            console.log('⛔ Server has been deboarded — auto-uninstalling...');
                            const installDir = process.env.INSTALL_DIR || '/opt/hector-monitor';
                            exec(`bash ${installDir}/uninstall.sh --install-dir ${installDir}`, (err) => {
                                if (err) console.error('Uninstall script error:', err.message);
                                setTimeout(() => process.exit(0), 2000);
                            });
                            return;
                        }
                    } catch (_) {}
                }
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    console.error(`❌ Monitor API error HTTP ${res.statusCode}: ${d}`);
                }
            });
        });
        req.on('error', (e) => console.error(`❌ Monitor API error: ${e.message}`));
        req.on('timeout', () => { req.destroy(); console.error('❌ Monitor API timeout'); });
        req.write(body);
        req.end();
    } catch (e) {
        console.error(`❌ Monitor API error: ${e.message}`);
    }
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── ALERT SENDER (posts to backend, backend handles OppEx escalation) ──────
/**
 * All alerts go to the Monitor backend via sendToMonitor('/event').
 * The backend stores them in PostgreSQL and escalates to OppEx
 * if not acknowledged within the configured time window.
 */
function sendAlert({ type, severity, title, message, metadata }) {
    console.log(`📤 [${severity.toUpperCase()}] ${title}`);

    // Send to Monitor backend — backend stores in PostgreSQL and handles OppEx escalation
    sendToMonitor('/event', {
        event_type: type,
        severity,
        title,
        message,
        process_name: metadata?.process_name || '',
        metadata,
    });
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── CPU USAGE ───────────────────────────────────────────────────────────────
// Linux: reads /proc/stat (zero overhead)
// macOS: runs `top -l 2 -n 0` and parses the idle% from the second sample
let _prevCpu = null;
const IS_LINUX = os.platform() === 'linux';

function readProcStat() {
    try {
        const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
        const parts = line.trim().split(/\s+/).slice(1).map(Number);
        const idle = parts[3] + (parts[4] || 0); // idle + iowait
        const total = parts.reduce((a, b) => a + b, 0);
        return { idle, total };
    } catch (_) {
        return null;
    }
}

function getCpuPercentMacOS() {
    // `top -l 2 -n 0` takes two samples; the second is accurate.
    // Output line: "CPU usage: 5.35% user, 11.33% sys, 83.32% idle"
    return new Promise((resolve) => {
        exec('top -l 2 -n 0 | grep -E "^CPU"', { timeout: 8000 }, (err, stdout) => {
            if (err || !stdout) return resolve(null);
            // Take the LAST matching line (second sample)
            const lines = stdout.trim().split('\n').filter(Boolean);
            const line = lines[lines.length - 1];
            const match = line.match(/([\d.]+)%\s*idle/);
            if (!match) return resolve(null);
            const idle = parseFloat(match[1]);
            resolve(parseFloat((100 - idle).toFixed(2)));
        });
    });
}

function getCpuPercent() {
    if (!IS_LINUX) return getCpuPercentMacOS();

    const cur = readProcStat();
    if (!cur) return getCpuPercentMacOS(); // /proc/stat unavailable, try macOS

    if (!_prevCpu) {
        _prevCpu = cur;
        return new Promise((resolve) => {
            setTimeout(() => {
                const next = readProcStat();
                _prevCpu = next;
                const dIdle = next.idle - cur.idle;
                const dTotal = next.total - cur.total;
                resolve(dTotal === 0 ? 0 : parseFloat((100 * (1 - dIdle / dTotal)).toFixed(2)));
            }, 200);
        });
    }

    const dIdle = cur.idle - _prevCpu.idle;
    const dTotal = cur.total - _prevCpu.total;
    _prevCpu = cur;
    return Promise.resolve(
        dTotal === 0 ? 0 : parseFloat((100 * (1 - dIdle / dTotal)).toFixed(2))
    );
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── MEMORY ──────────────────────────────────────────────────────────────────
// macOS: os.freemem() counts file cache as "used" → always looks ~99%.
//        We use `vm_stat` to read only wired + active pages (real app memory).
// Linux: reads /proc/meminfo for MemAvailable (accurate, excludes reclaimable cache).
function getMemoryPercent() {
    const total = os.totalmem();

    if (IS_LINUX) {
        // Try /proc/meminfo for MemAvailable (most accurate on Linux)
        try {
            const info = fs.readFileSync('/proc/meminfo', 'utf8');
            const available = parseInt(info.match(/MemAvailable:\s+(\d+)/)[1]) * 1024;
            const used = total - available;
            return {
                percent: parseFloat(((used / total) * 100).toFixed(2)),
                usedGB: (used / 1073741824).toFixed(2),
                totalGB: (total / 1073741824).toFixed(2),
            };
        } catch (_) { /* fall through to os.freemem */ }
    }

    // macOS: use os.freemem() as a quick synchronous estimate;
    // the accurate async vm_stat version is called separately.
    const free = os.freemem();
    const used = total - free;
    return {
        percent: parseFloat(((used / total) * 100).toFixed(2)),
        usedGB: (used / 1073741824).toFixed(2),
        totalGB: (total / 1073741824).toFixed(2),
        _isCached: !IS_LINUX, // flag so health check can override with vm_stat
    };
}

/**
 * macOS only: parse vm_stat to get REAL memory pressure.
 * Counts only wired + active pages — excludes file cache ("inactive" pages)
 * which macOS reclaims instantly and should NOT trigger alerts.
 */
function getMacOSRealMemory() {
    return new Promise((resolve) => {
        exec('vm_stat', { timeout: 3000 }, (err, stdout) => {
            if (err || !stdout) return resolve(null);

            const pageSize = 16384; // macOS default page size (16KB on Apple Silicon, 4KB on Intel)
            // Detect page size from first line: "Mach Virtual Memory Statistics: (page size of 16384 bytes)"
            const psMatch = stdout.match(/page size of (\d+) bytes/);
            const ps = psMatch ? parseInt(psMatch[1]) : pageSize;

            const get = (key) => {
                const m = stdout.match(new RegExp(key + ':\\s+(\\d+)'));
                return m ? parseInt(m[1]) * ps : 0;
            };

            const wired = get('Pages wired down');
            const active = get('Pages active');
            // "Pages occupied by compressor" = compressed memory (counts as used)
            const compressed = get('Pages occupied by compressor');
            const total = os.totalmem();

            const usedBytes = wired + active + compressed;
            const percent = parseFloat(((usedBytes / total) * 100).toFixed(2));

            resolve({
                percent,
                usedGB: (usedBytes / 1073741824).toFixed(2),
                totalGB: (total / 1073741824).toFixed(2),
            });
        });
    });
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── DISK (df shell command) ──────────────────────────────────────────────────
function getDiskPercent() {
    return new Promise((resolve) => {
        exec("df / | awk 'NR==2 {print $2,$3,$4,$5}'", { timeout: 3000 }, (err, stdout) => {
            if (err || !stdout.trim()) return resolve(null);
            const [total, used, free, pct] = stdout.trim().split(/\s+/);
            resolve({
                percent: parseInt(pct),
                usedKB: parseInt(used),
                totalKB: parseInt(total),
                freeKB: parseInt(free),
            });
        });
    });
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── HEALTH CHECK ────────────────────────────────────────────────────────────
const breach = { cpu: 0, memory: 0, disk: 0 };

async function runHealthCheck() {
    const ts = new Date().toISOString();
    console.log(`\n🔍 [${ts}] Health check`);

    // CPU
    const cpu = await getCpuPercent();
    if (cpu !== null) {
        console.log(`  CPU:    ${cpu}%`);
        if (cpu > THRESHOLDS.cpu) {
            if (++breach.cpu >= BREACH_BEFORE_ALERT) {
                sendAlert({
                    type: 'health_cpu',
                    severity: cpu > 95 ? 'critical' : 'warning',
                    title: `🔥 High CPU on ${SERVER_NAME}: ${cpu}%`,
                    message: `CPU exceeded ${THRESHOLDS.cpu}% threshold.`,
                    metadata: { cpu_percent: cpu, threshold: THRESHOLDS.cpu },
                });
                breach.cpu = 0;
            }
        } else { breach.cpu = 0; }
    }

    // Memory — use vm_stat on macOS for accurate reading (excludes file cache)
    let mem = getMemoryPercent();
    if (!IS_LINUX) {
        const real = await getMacOSRealMemory();
        if (real) mem = real;
    }
    console.log(`  Memory: ${mem.percent}% (${mem.usedGB}GB / ${mem.totalGB}GB)`);
    if (mem.percent > THRESHOLDS.memory) {
        if (++breach.memory >= BREACH_BEFORE_ALERT) {
            sendAlert({
                type: 'health_memory',
                severity: mem.percent > 95 ? 'critical' : 'warning',
                title: `🧠 High Memory on ${SERVER_NAME}: ${mem.percent}%`,
                message: `Memory exceeded ${THRESHOLDS.memory}% threshold.`,
                metadata: { memory_percent: mem.percent, used_gb: mem.usedGB, total_gb: mem.totalGB, threshold: THRESHOLDS.memory },
            });
            breach.memory = 0;
        }
    } else { breach.memory = 0; }

    // Disk
    const disk = await getDiskPercent();
    if (disk) {
        console.log(`  Disk:   ${disk.percent}%`);
        if (disk.percent > THRESHOLDS.disk) {
            if (++breach.disk >= BREACH_BEFORE_ALERT) {
                sendAlert({
                    type: 'health_disk',
                    severity: disk.percent > 95 ? 'critical' : 'warning',
                    title: `💾 High Disk on ${SERVER_NAME}: ${disk.percent}%`,
                    message: `Disk exceeded ${THRESHOLDS.disk}% threshold.`,
                    metadata: { disk_percent: disk.percent, used_kb: disk.usedKB, total_kb: disk.totalKB, free_kb: disk.freeKB, threshold: THRESHOLDS.disk },
                });
                breach.disk = 0;
            }
        } else { breach.disk = 0; }
    }

    // PM2 uptime poll — detect restarts of other services
    await pollPM2Uptime();

    // Build rich PM2 process data from latest jlist
    const pm2FullData = await getPM2List();
    const pm2Processes = [];
    if (pm2FullData) {
        for (const proc of pm2FullData) {
            if (proc.name === 'hector-monitor') continue;
            pm2Processes.push({
                name: proc.name,
                pid: proc.pid,
                status: proc.pm2_env?.status || 'unknown',
                cpu: proc.monit?.cpu || 0,
                memory: proc.monit?.memory || 0,
                memoryMB: proc.monit?.memory ? Math.round(proc.monit.memory / 1024 / 1024) : 0,
                restarts: proc.pm2_env?.restart_time || 0,
                uptime: proc.pm2_env?.pm_uptime || 0,
                execMode: proc.pm2_env?.exec_mode || '',
                instances: proc.pm2_env?.instances || 1,
                script: proc.pm2_env?.pm_exec_path || '',
                cwd: proc.pm2_env?.pm_cwd || '',
                nodeVersion: proc.pm2_env?.node_version || '',
            });
        }
    }

    // Send health heartbeat to backend (every interval, regardless of thresholds)
    sendToMonitor('/heartbeat', {
        cpu_percent: cpu,
        memory_percent: mem.percent,
        memory_used_gb: mem.usedGB,
        memory_total_gb: mem.totalGB,
        disk_percent: disk ? disk.percent : null,
        pm2_processes: pm2Processes,
        server_metadata: {
            platform: os.platform(),
            arch: os.arch(),
            cpus: os.cpus().length,
            cpu_model: os.cpus()[0]?.model || '',
            total_memory_gb: (os.totalmem() / 1024 / 1024 / 1024).toFixed(1),
            free_memory_gb: (os.freemem() / 1024 / 1024 / 1024).toFixed(1),
            node_version: process.version,
            uptime_seconds: os.uptime(),
            hostname: os.hostname(),
            disk_total_kb: disk ? disk.totalKB : null,
            disk_used_kb: disk ? disk.usedKB : null,
            disk_free_kb: disk ? disk.freeKB : null,
        },
    });
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── PM2 BUS (connect via PM2's own socket, no pm2 npm package) ──────────────
/**
 * PM2 exposes a JSON-RPC bus over a Unix socket at:
 *   $HOME/.pm2/pub.sock  (publish socket — process events)
 *
 * We read raw newline-delimited JSON from it.
 * This avoids requiring the heavy pm2 npm package entirely.
 */
// ── Minimal msgpack decoder (covers all types PM2 pub.sock emits) ─────────────
function msgpackDecode(buf, offset = 0) {
    const b = buf[offset];
    // nil
    if (b === 0xc0) return [null, offset + 1];
    // bool
    if (b === 0xc2) return [false, offset + 1];
    if (b === 0xc3) return [true, offset + 1];
    // positive fixint
    if (b <= 0x7f) return [b, offset + 1];
    // negative fixint
    if (b >= 0xe0) return [b - 256, offset + 1];
    // uint8/16/32
    if (b === 0xcc) return [buf[offset + 1], offset + 2];
    if (b === 0xcd) return [buf.readUInt16BE(offset + 1), offset + 3];
    if (b === 0xce) return [buf.readUInt32BE(offset + 1), offset + 5];
    // int8/16/32
    if (b === 0xd0) return [buf.readInt8(offset + 1), offset + 2];
    if (b === 0xd1) return [buf.readInt16BE(offset + 1), offset + 3];
    if (b === 0xd2) return [buf.readInt32BE(offset + 1), offset + 5];
    // float32/64
    if (b === 0xca) return [buf.readFloatBE(offset + 1), offset + 5];
    if (b === 0xcb) return [buf.readDoubleBE(offset + 1), offset + 9];
    // fixstr
    if ((b & 0xe0) === 0xa0) {
        const len = b & 0x1f;
        return [buf.slice(offset + 1, offset + 1 + len).toString('utf8'), offset + 1 + len];
    }
    // str8/16/32
    if (b === 0xd9) { const len = buf[offset + 1]; return [buf.slice(offset + 2, offset + 2 + len).toString('utf8'), offset + 2 + len]; }
    if (b === 0xda) { const len = buf.readUInt16BE(offset + 1); return [buf.slice(offset + 3, offset + 3 + len).toString('utf8'), offset + 3 + len]; }
    if (b === 0xdb) { const len = buf.readUInt32BE(offset + 1); return [buf.slice(offset + 5, offset + 5 + len).toString('utf8'), offset + 5 + len]; }
    // fixarray
    if ((b & 0xf0) === 0x90) {
        const count = b & 0x0f; let pos = offset + 1; const arr = [];
        for (let i = 0; i < count; i++) { const [v, np] = msgpackDecode(buf, pos); arr.push(v); pos = np; }
        return [arr, pos];
    }
    // array16
    if (b === 0xdc) {
        const count = buf.readUInt16BE(offset + 1); let pos = offset + 3; const arr = [];
        for (let i = 0; i < count; i++) { const [v, np] = msgpackDecode(buf, pos); arr.push(v); pos = np; }
        return [arr, pos];
    }
    // fixmap
    if ((b & 0xf0) === 0x80) {
        const count = b & 0x0f; let pos = offset + 1; const obj = {};
        for (let i = 0; i < count; i++) { const [k, p1] = msgpackDecode(buf, pos); const [v, p2] = msgpackDecode(buf, p1); obj[k] = v; pos = p2; }
        return [obj, pos];
    }
    // map16/32
    if (b === 0xde) {
        const count = buf.readUInt16BE(offset + 1); let pos = offset + 3; const obj = {};
        for (let i = 0; i < count; i++) { const [k, p1] = msgpackDecode(buf, pos); const [v, p2] = msgpackDecode(buf, p1); obj[k] = v; pos = p2; }
        return [obj, pos];
    }
    if (b === 0xdf) {
        const count = buf.readUInt32BE(offset + 1); let pos = offset + 5; const obj = {};
        for (let i = 0; i < count; i++) { const [k, p1] = msgpackDecode(buf, pos); const [v, p2] = msgpackDecode(buf, p1); obj[k] = v; pos = p2; }
        return [obj, pos];
    }
    // bin8/16/32 — return as Buffer
    if (b === 0xc4) { const len = buf[offset + 1]; return [buf.slice(offset + 2, offset + 2 + len), offset + 2 + len]; }
    if (b === 0xc5) { const len = buf.readUInt16BE(offset + 1); return [buf.slice(offset + 3, offset + 3 + len), offset + 3 + len]; }
    if (b === 0xc6) { const len = buf.readUInt32BE(offset + 1); return [buf.slice(offset + 5, offset + 5 + len), offset + 5 + len]; }
    // unknown — skip 1 byte
    return [undefined, offset + 1];
}
// ─────────────────────────────────────────────────────────────────────────────

function startPM2Watcher() {
    const sockPath = process.env.PM2_HOME
        ? `${process.env.PM2_HOME}/pub.sock`
        : `${os.homedir()}/.pm2/pub.sock`;

    function connect() {
        const client = net.createConnection(sockPath);

        client.on('connect', () => {
            console.log('✅ PM2 pub.sock connected. Watching process events...');
        });

        // PM2 pub.sock (pm2-axon) framing:
        //   [4-byte little-endian length][msgpack payload]
        // Payload is a msgpack array: [eventName, processData]
        let buf = Buffer.alloc(0);

        client.on('data', (chunk) => {
            buf = Buffer.concat([buf, chunk]);

            while (buf.length >= 4) {
                const msgLen = buf.readUInt32LE(0);   // ← little-endian!
                if (buf.length < 4 + msgLen) break;

                const msgBuf = buf.slice(4, 4 + msgLen);
                buf = buf.slice(4 + msgLen);

                let msg;
                try { [msg] = msgpackDecode(msgBuf, 0); } catch (_) { continue; }
                if (!msg) continue;

                // Payload is [eventName, data] array
                let eventName, proc;
                if (Array.isArray(msg)) {
                    eventName = String(msg[0] || '');
                    proc = (msg[1] && typeof msg[1] === 'object') ? msg[1] : {};
                } else if (typeof msg === 'object') {
                    eventName = msg.event || '';
                    proc = msg.process || msg.data || {};
                } else { continue; }

                // Strip "process:" prefix (PM2 emits "process:exit", "process:restart", etc.)
                const event = eventName.replace(/^process:/, '');
                const procName = proc.name || proc.pm2_env?.name || '';

                // Log every non-log event for visibility
                if (!eventName.includes('log')) {
                    console.log(`  PM2 event: "${eventName}" process: "${procName}"`);
                }

                if (['restart', 'exit', 'stop', 'error'].includes(event)) {
                    sendRestartAlert({
                        type: 'pm2_restart',
                        severity: event === 'restart' ? 'warning' : 'critical',
                        title: `PM2 [${event.toUpperCase()}]: ${procName} on ${SERVER_NAME}`,
                        message: `Process "${procName}" triggered a "${event}" event.`,
                        metadata: {
                            process_name: procName,
                            event,
                            restart_count: proc.restart_time ?? proc.pm2_env?.restart_time,
                            pid: proc.pid,
                            memory_bytes: proc.memory ?? proc.monit?.memory,
                            cpu_percent: proc.cpu ?? proc.monit?.cpu,
                        },
                    }, procName);
                }
            }
        });

        client.on('error', (err) => {
            console.warn(`⚠️  PM2 socket error (${err.code}) — retrying in 10s`);
        });

        client.on('close', () => {
            console.warn('⚠️  PM2 socket closed — reconnecting in 10s...');
            setTimeout(connect, 10000);
        });
    }

    // Check socket exists before connecting
    fs.access(sockPath, fs.constants.R_OK, (err) => {
        if (err) {
            console.warn(`⚠️  PM2 socket not found at ${sockPath}`);
            console.warn('   PM2 watcher disabled. Is PM2 running?');
            return;
        }
        connect();
    });
}

// ─────────────────────────────────────────────────────────────────────────────

// Per-process restart alert cooldown: prevents duplicate alerts when both
// the socket watcher and the poller detect the same restart event within 30s.
const recentRestartAlerts = {};
const RESTART_ALERT_COOLDOWN_MS = 30_000;

function sendRestartAlert(alertObj, procName) {
    const now = Date.now();
    const last = recentRestartAlerts[procName] || 0;
    if (now - last < RESTART_ALERT_COOLDOWN_MS) {
        console.log(`  PM2: skipping duplicate restart alert for "${procName}" (cooldown)`);
        return;
    }
    recentRestartAlerts[procName] = now;
    sendAlert(alertObj);
}


// ─── PM2 UPTIME POLLER (catches restarts missed by the bus) ────────────────────
/**
 * Polls `pm2 jlist` on every health check interval.
 * Compares each process's restart_time and pm_uptime against a stored
 * baseline. Fires an alert if:
 *   • restart_time increased  → process restarted (caught by bus too, but
 *                               this is a safety net if bus missed it)
 *   • pm_uptime reset         → process restarted while monitor was down
 *
 * The monitor's own process (hector-monitor) is excluded.
 */

// baseline: { [processName]: { restarts, uptime, errLogPath, errLogSize } }
const pm2Baseline = {};
let pm2BaselineReady = false;

// Error keywords to watch for in stderr logs
const ERROR_PATTERNS = [
    /\bError\b/i,
    /\bException\b/i,
    /\bFATAL\b/,
    /\bUncaught\b/i,
    /\bUnhandledPromiseRejection\b/i,
    /\bCRITICAL\b/i,
    /\bSegfault\b/i,
    /\bOOM\b/,
    /out of memory/i,
    /ECONNREFUSED/,
    /EADDRINUSE/,
];

// PM2 internal messages that should NOT trigger error alerts
const PM2_NOISE_PATTERNS = [
    /SDK releases are limited to address critical/i,
    /\[PM2\]/,
    /pm2\.io/i,
    /keymetrics/i,
    /Use --update-env/i,
    /Applying action/i,
];

function matchesErrorPattern(line) {
    // Skip PM2's own internal noise first
    if (PM2_NOISE_PATTERNS.some(re => re.test(line))) return false;
    return ERROR_PATTERNS.some(re => re.test(line));
}

// Resolve pm2 binary — systemd runs with a minimal PATH so 'pm2' may not be found.
// We try: PM2_BIN env var → which pm2 → common NVM/system locations.
let PM2_BIN = process.env.PM2_BIN || '';
if (!PM2_BIN) {
    const { execSync } = require('child_process');
    try { PM2_BIN = execSync('which pm2', { encoding: 'utf8' }).trim(); } catch (_) { }
}
if (!PM2_BIN) {
    // Common NVM paths
    const candidates = [
        `${os.homedir()}/.nvm/versions/node/$(node --version)/bin/pm2`,
        '/usr/local/bin/pm2',
        '/usr/bin/pm2',
    ];
    // Try to find via ls of nvm node versions
    try {
        const { execSync } = require('child_process');
        const nvmDir = `${os.homedir()}/.nvm/versions/node`;
        const versions = execSync(`ls ${nvmDir}`, { encoding: 'utf8' }).trim().split('\n');
        for (const v of versions.reverse()) {
            candidates.unshift(`${nvmDir}/${v}/bin/pm2`);
        }
    } catch (_) { }
    for (const c of candidates) {
        try { require('fs').accessSync(c, require('fs').constants.X_OK); PM2_BIN = c; break; } catch (_) { }
    }
}
console.log(`  PM2 binary: ${PM2_BIN || '(not found — pm2 jlist disabled)'}`);

function getPM2List() {
    if (!PM2_BIN) return Promise.resolve(null);
    return new Promise((resolve) => {
        exec(`"${PM2_BIN}" jlist`, { timeout: 5000 }, (err, stdout) => {
            if (err || !stdout.trim()) {
                if (err) console.warn('  PM2 jlist error:', err.message);
                return resolve(null);
            }
            try {
                const list = JSON.parse(stdout);
                resolve(list);
            } catch (_) { resolve(null); }
        });
    });
}

async function pollPM2Uptime() {
    const list = await getPM2List();
    if (!list) return;

    for (const proc of list) {
        const name = proc.name;
        const restarts = proc.pm2_env?.restart_time ?? 0;
        // pm_uptime is the timestamp (ms) when the process last started
        const uptime = proc.pm2_env?.pm_uptime ?? 0;
        const status = proc.pm2_env?.status ?? 'unknown';

        // Skip our own monitor process
        if (name === 'hector-monitor') continue;

        if (!pm2BaselineReady) {
            // First run: just record baseline, don't alert
            pm2Baseline[name] = { restarts, uptime };
            continue;
        }

        const prev = pm2Baseline[name];

        if (!prev) {
            // New process appeared since last poll
            console.log(`  PM2: New process detected — ${name} (status: ${status})`);
            pm2Baseline[name] = { restarts, uptime };
            continue;
        }

        const restartIncreased = restarts > prev.restarts;
        const uptimeReset = uptime > 0 && prev.uptime > 0 && uptime > prev.uptime + 5000;
        // uptimeReset: uptime timestamp moved forward = process restarted
        // (we add 5s buffer to avoid false positives from clock drift)

        if (restartIncreased || uptimeReset) {
            const restartDelta = restarts - prev.restarts;
            console.log(`  ⚠️  PM2 uptime change detected: ${name} (restarts: ${prev.restarts} → ${restarts})`);

            sendRestartAlert({
                type: 'pm2_restart',
                severity: status === 'stopped' || status === 'errored' ? 'critical' : 'warning',
                title: `PM2 [RESTART DETECTED]: ${name} on ${SERVER_NAME}`,
                message: `Process "${name}" restarted ${restartDelta > 1 ? restartDelta + ' times ' : ''}since last check. Detected via uptime polling.`,
                metadata: {
                    process_name: name,
                    event: 'restart',
                    restart_count: restarts,
                    restart_delta: restartDelta,
                    status,
                    pid: proc.pid,
                    memory_bytes: proc.monit?.memory,
                    cpu_percent: proc.monit?.cpu,
                },
            }, name);
        }

        // Update baseline (preserve errLogPath/errLogSize)
        pm2Baseline[name] = { ...pm2Baseline[name], restarts, uptime };
    }

    if (!pm2BaselineReady) {
        pm2BaselineReady = true;
        const names = list.filter(p => p.name !== 'hector-monitor').map(p => p.name);
        console.log(`  PM2: Baseline set for [${names.join(', ')}]`);
    }

    // After baseline is ready, check error logs
    if (pm2BaselineReady) await checkPM2ErrorLogs(list);
}

// ─── PM2 ERROR LOG WATCHER ────────────────────────────────────────────────────────────
/**
 * For each PM2 process, reads only the NEW bytes written to its error log
 * since the last check (tracks file size as cursor — zero re-reading).
 * Scans new lines for error keywords and fires an alert with the actual
 * error text included.
 */
async function checkPM2ErrorLogs(list) {
    for (const proc of list) {
        const name = proc.name;
        const logPath = proc.pm2_env?.pm_err_log_path;

        if (name === 'hector-monitor') continue;
        if (!logPath) continue;

        // Get current file size
        let stat;
        try { stat = fs.statSync(logPath); } catch (_) { continue; }
        const currentSize = stat.size;

        const baseline = pm2Baseline[name] || {};
        const lastSize = baseline.errLogSize ?? currentSize; // first run: set cursor

        // Update cursor in baseline
        if (!pm2Baseline[name]) pm2Baseline[name] = {};
        pm2Baseline[name].errLogPath = logPath;
        pm2Baseline[name].errLogSize = currentSize;

        // Nothing new written
        if (currentSize <= lastSize) continue;

        // Log was rotated (size shrank) — reset cursor
        if (currentSize < lastSize) {
            pm2Baseline[name].errLogSize = currentSize;
            continue;
        }

        // Read only the new bytes
        const newByteCount = currentSize - lastSize;
        let newContent = '';
        try {
            const fd = fs.openSync(logPath, 'r');
            const buf = Buffer.alloc(Math.min(newByteCount, 8192)); // cap at 8KB per check
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, lastSize);
            fs.closeSync(fd);
            newContent = buf.slice(0, bytesRead).toString('utf8');
        } catch (_) { continue; }

        // Scan new lines for error patterns
        const newLines = newContent.split('\n').filter(l => l.trim());
        const errorLines = newLines.filter(matchesErrorPattern);

        if (errorLines.length === 0) continue;

        // Deduplicate: only alert if error text is different from last alerted
        const errorSummary = errorLines.slice(0, 5).join(' | ').slice(0, 300);
        if (baseline.lastErrorSummary === errorSummary) continue;
        pm2Baseline[name].lastErrorSummary = errorSummary;

        console.log(`  🚨 PM2 error detected in [${name}]: ${errorLines[0].slice(0, 100)}`);

        sendAlert({
            type: 'pm2_error',
            severity: 'critical',
            title: `🚨 PM2 Error in "${name}" on ${SERVER_NAME}`,
            message: `New errors detected in the stderr log of process "${name}".`,
            metadata: {
                process_name: name,
                error_count: errorLines.length,
                error_lines: errorLines.slice(0, 5), // first 5 error lines
                log_path: logPath,
            },
        });
    }
}
// ─────────────────────────────────────────────────────────────────────────────


// ─── STARTUP ─────────────────────────────────────────────────────────────────
console.log(`🚀 Hector Monitor starting on ${SERVER_NAME}`);
console.log(`   Thresholds → CPU: ${THRESHOLDS.cpu}% | Mem: ${THRESHOLDS.memory}% | Disk: ${THRESHOLDS.disk}%`);
console.log(`   Health check every ${HEALTH_INTERVAL_MS / 1000}s | Alert after ${BREACH_BEFORE_ALERT} consecutive breaches\n`);

startPM2Watcher();
runHealthCheck();
setInterval(runHealthCheck, HEALTH_INTERVAL_MS);
// ─────────────────────────────────────────────────────────────────────────────
