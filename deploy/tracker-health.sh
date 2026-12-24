#!/usr/bin/env bash
set -uo pipefail
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

DB_PATH="/root/rift-tracker/backend/database.sqlite"
PM2_ERR_LOG="/root/.pm2/logs/rift-tracker-backend-error.log"
PM2_OUT_LOG="/root/.pm2/logs/rift-tracker-backend-out.log"
ALERTS_LOG="/var/log/tracker-alerts.log"

echo "=== TRACKER HEALTH CHECK ($(date -u '+%Y-%m-%d %H:%M:%S UTC')) ==="

echo ""
echo "--- 1. Base de datos ---"
ls -lh "${DB_PATH}"* 2>/dev/null || echo "No se encontraron ficheros de database.sqlite"
DB_CHECK_OUT=$(python3 - <<'PY'
import os, sqlite3, sys

db_path = "/root/rift-tracker/backend/database.sqlite"
wal_path = db_path + "-wal"
shm_path = db_path + "-shm"

main_b = os.path.getsize(db_path) if os.path.exists(db_path) else 0
wal_b = os.path.getsize(wal_path) if os.path.exists(wal_path) else 0
shm_b = os.path.getsize(shm_path) if os.path.exists(shm_path) else 0
total_b = main_b + wal_b + shm_b

mode = "unknown"
ro_err = ""
try:
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=3)
    row = conn.execute("PRAGMA journal_mode").fetchone()
    mode = str(row[0]).lower() if row else "unknown"
    conn.close()
except sqlite3.Error as e:
    ro_err = str(e)

print(f"journal_mode={mode}")
if ro_err:
    print(f"ro_error={ro_err}")
print(f"bytes: main={main_b} ({main_b/1048576:.1f} MB), wal={wal_b} ({wal_b/1048576:.2f} MB), shm={shm_b} ({shm_b/1024:.1f} KB), total={total_b} ({total_b/1048576:.1f} MB)")

warnings = []
if ro_err:
    warnings.append(f"fallo lectura solo-lectura ({ro_err})")
elif mode != "wal":
    warnings.append(f"journal_mode={mode} (esperado: wal)")
if wal_b > 67108864:
    warnings.append(f"-wal supera 64 MB ({wal_b/1048576:.1f} MB)")
if total_b > 734003200:
    warnings.append(f"suma supera 700 MB ({total_b/1048576:.1f} MB)")

print("Veredicto: " + ("AVISO: " + "; ".join(warnings) if warnings else "OK"))
PY
)
echo "$DB_CHECK_OUT"

echo ""
echo "--- 2. Disco ---"
df -h /
VAR_LOG_SIZE=$(du -sh /var/log 2>/dev/null | awk '{print $1}')
echo "/var/log size: ${VAR_LOG_SIZE:-desconocido}"
DISK_PCT=$(df -P / | awk 'NR==2 {gsub("%",""); print $5}')
if [ "${DISK_PCT:-0}" -ge 80 ]; then
  echo "Veredicto: AVISO: uso de disco al ${DISK_PCT}% (>= 80%)"
else
  echo "Veredicto: OK (uso ${DISK_PCT}% < 80%)"
fi

echo ""
echo "--- 3. PM2 ---"
PM2_OUT=$(python3 - <<'PY'
import json, subprocess

try:
    proc = subprocess.run(["pm2", "jlist"], capture_output=True, text=True, timeout=15)
except Exception as e:
    print(f"Error ejecutando pm2 jlist: {e}")
    print("Veredicto: AVISO: no se pudo ejecutar pm2 jlist")
    raise SystemExit(0)

raw = (proc.stdout or "").strip()
err = (proc.stderr or "").strip()
idx = raw.find("[")
if idx > 0:
    raw = raw[idx:]

if not raw:
    print(f"pm2 jlist vacío (rc={proc.returncode}, stderr={err[:200]})")
    print("Veredicto: AVISO: no se pudo leer pm2 jlist")
    raise SystemExit(0)

try:
    procs = json.loads(raw)
except Exception as e:
    print(f"Error parseando pm2 jlist: {e}")
    print("Veredicto: AVISO: JSON de pm2 jlist inválido")
    raise SystemExit(0)

if not procs:
    print("Sin procesos PM2")
    print("Veredicto: AVISO: lista de procesos vacía")
    raise SystemExit(0)

non_online = []
for p in procs:
    name = p.get("name", "?")
    env = p.get("pm2_env") or {}
    monit = p.get("monit") or {}
    status = env.get("status", "unknown")
    restarts = env.get("restart_time", 0)
    mem_mb = (monit.get("memory", 0) or 0) / 1048576.0
    print(f"  - {name}: status={status}, restarts={restarts}, mem={mem_mb:.1f} MB")
    if status != "online":
        non_online.append(f"{name}={status}")

if non_online:
    print("Veredicto: AVISO: procesos no online (" + ", ".join(non_online) + ")")
else:
    print("Veredicto: OK")
PY
)
echo "$PM2_OUT"

echo ""
echo "--- 4. Logs de rift-tracker-backend ---"
LOGS_OUT=$(python3 - <<'PY'
import json, os

state_path = "/var/tmp/tracker-health.last"
logs = {
    "error": "/root/.pm2/logs/rift-tracker-backend-error.log",
    "out": "/root/.pm2/logs/rift-tracker-backend-out.log",
}

totals = {"SQLITE_BUSY": 0, "Insert failed": 0, "Aborted (fail-closed)": 0, "cb_3000": 0}
missing = []

for label, path in logs.items():
    if not os.path.exists(path):
        missing.append(path)
        continue
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        lines = f.readlines()
    busy = sum(1 for ln in lines if "SQLITE_BUSY" in ln)
    ins = sum(1 for ln in lines if "Insert failed" in ln)
    aborted = sum(1 for ln in lines if "[DB Auto-Prune]" in ln and "fail-closed" in ln)
    cb = sum(1 for ln in lines[-3000:] if "Circuit Breaker] Opened" in ln)
    totals["SQLITE_BUSY"] += busy
    totals["Insert failed"] += ins
    totals["Aborted (fail-closed)"] += aborted
    totals["cb_3000"] += cb
    print(f"  {label} ({path}, {len(lines)} líneas): SQLITE_BUSY={busy}, Insert failed={ins}, Aborted (fail-closed)={aborted}, Circuit Breaker] Opened (últimas 3000)={cb}")

prev = None
if os.path.exists(state_path):
    try:
        with open(state_path, "r", encoding="utf-8") as sf:
            parsed = json.load(sf)
            if isinstance(parsed, dict):
                prev = parsed
    except Exception:
        prev = None

def fmt_delta(key):
    if prev is None or key not in prev:
        return "sin ref."
    d = totals[key] - int(prev[key])
    return f"+{d}" if d >= 0 else str(d)

print(
    "  Total: "
    f"SQLITE_BUSY={totals['SQLITE_BUSY']} ({fmt_delta('SQLITE_BUSY')}), "
    f"Insert failed={totals['Insert failed']} ({fmt_delta('Insert failed')}), "
    f"Aborted (fail-closed)={totals['Aborted (fail-closed)']} ({fmt_delta('Aborted (fail-closed)')}), "
    f"Circuit Breaker] Opened (últimas 3000 por log)={totals['cb_3000']} ({fmt_delta('cb_3000')})"
)

fd = os.open(state_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as sf:
        json.dump(totals, sf)
        sf.write("\n")
finally:
    os.chmod(state_path, 0o600)

warnings = []
if missing:
    warnings.append("faltan logs: " + ", ".join(missing))

if prev is None:
    if warnings:
        print("Veredicto: AVISO: " + "; ".join(warnings))
    else:
        print("Veredicto: OK (sin referencia previa)")
else:
    for key, label in [
        ("SQLITE_BUSY", "SQLITE_BUSY"),
        ("Insert failed", "Insert failed"),
        ("Aborted (fail-closed)", "Aborted (fail-closed)"),
        ("cb_3000", "Circuit Breaker] Opened"),
    ]:
        d = totals[key] - int(prev.get(key, 0))
        if d > 0:
            warnings.append(f"{label} +{d}")
    print("Veredicto: " + ("AVISO: incrementos desde ejecución anterior (" + ", ".join(warnings) + ")" if warnings else "OK"))
PY
)
echo "$LOGS_OUT"

echo ""
echo "--- 5. Tráfico (última hora rolling, scraper Chrome/159) ---"
TRAFFIC_OUT=$(python3 - <<'PY'
import datetime, os, re

files = ["/var/log/nginx/access.log", "/var/log/nginx/access.log.1"]
now_utc = datetime.datetime.now(datetime.timezone.utc)
cutoff = now_utc - datetime.timedelta(hours=1)

ts_re = re.compile(r'\[(\d{2}/[A-Za-z]{3}/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4})\]')
req_re = re.compile(r'"[^"]*"\s+(\d{3})\s+')
ua_re = re.compile(r'X11; Linux x86_64.*Chrome/159')

total = 0
status_429 = 0
read_files = []
read_errors = []

for path in files:
    if not os.path.exists(path):
        continue
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            read_files.append(path)
            for line in f:
                if not ua_re.search(line):
                    continue
                m_ts = ts_re.search(line)
                if not m_ts:
                    continue
                try:
                    dt = datetime.datetime.strptime(m_ts.group(1), "%d/%b/%Y:%H:%M:%S %z").astimezone(datetime.timezone.utc)
                except ValueError:
                    continue
                if cutoff <= dt <= now_utc:
                    total += 1
                    m_st = req_re.search(line)
                    if m_st and m_st.group(1) == "429":
                        status_429 += 1
    except OSError as e:
        read_errors.append(f"{path}: {e}")

print(f"  Ventana UTC: {cutoff.strftime('%Y-%m-%d %H:%M:%S')} .. {now_utc.strftime('%Y-%m-%d %H:%M:%S')}")
print(f"  Ficheros leídos: {', '.join(read_files) if read_files else 'ninguno'}")
if read_errors:
    print(f"  Errores de lectura: {'; '.join(read_errors)}")
print(f"  Peticiones Chrome/159 última hora: {total} (HTTP 429: {status_429})")

warnings = []
if read_errors:
    warnings.append("error leyendo access.log")
if total > 3000:
    warnings.append(f"{total} peticiones > 3000")

print("Veredicto: " + ("AVISO: " + "; ".join(warnings) if warnings else "OK"))
PY
)
echo "$TRAFFIC_OUT"

echo ""
echo "--- 6. Alertas ---"
if [ -f "$ALERTS_LOG" ]; then
  echo "Tamaño $ALERTS_LOG: $(wc -c < "$ALERTS_LOG") bytes"
  echo "Últimas 5 líneas:"
  tail -n 5 "$ALERTS_LOG" | sed 's/^/  /' || true
else
  echo "$ALERTS_LOG no existe"
fi

echo "Marcas de cooldown (/tmp/tracker-alert-*.last):"
FOUND_STAMP=0
for f in /tmp/tracker-alert-*.last; do
  if [ -e "$f" ]; then
    FOUND_STAMP=1
    ls -l "$f"
  fi
done
if [ "$FOUND_STAMP" -eq 0 ]; then
  echo "  (ninguna marca activa)"
fi

CRON_COUNT=$( (crontab -l 2>/dev/null || true) | grep -c 'tracker-alert' || true )
echo "Líneas tracker-alert en crontab: $CRON_COUNT"
if [ "$CRON_COUNT" -ne 3 ]; then
  echo "Veredicto: AVISO: esperadas 3 líneas tracker-alert en crontab, encontradas $CRON_COUNT"
else
  echo "Veredicto: OK"
fi

echo ""
echo "--- 7. Backups en /root (solo lectura) ---"
FOUND_BAK=0
for f in /root/*.tgz /root/*.sqlite* /root/*.gz; do
  if [ -e "$f" ]; then
    FOUND_BAK=1
    ls -lh --time-style='+%Y-%m-%d %H:%M:%S' "$f"
  fi
done
if [ "$FOUND_BAK" -eq 0 ]; then
  echo "  (ningún fichero de backup .tgz/.sqlite*/.gz en /root)"
fi
echo "Veredicto: OK"
