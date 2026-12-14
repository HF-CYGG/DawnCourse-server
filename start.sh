#!/bin/sh
# 文件说明：Dawn Course 单容器 All-in-One 启动脚本（内置 PostgreSQL + Redis + script-runner + llm-backend + Nginx）。
# 兼容 1Panel / Docker 单容器一键升级：自动保留 /data 与 /shared/parsers 持久化卷，
# 启动前检测 PG 主版本一致性、自动补齐单容器运行期默认路径并刷新脚本签名边车。
set -eu

mkdir -p /shared/parsers /shared/parsers/metrics /data /data/backups /run/redis
touch /shared/parsers/llm-backend.log /shared/parsers/nginx_access.log /shared/parsers/nginx_error.log

export POSTGRES_DB="${POSTGRES_DB:-dawn_course}"
export POSTGRES_USER="${POSTGRES_USER:-dawn}"
export POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-dawn}"
export POSTGRES_DATA_DIR="${POSTGRES_DATA_DIR:-/data/postgres}"
export BACKEND_PORT="${PORT:-8080}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379}"
export RUNNER_URL="${RUNNER_URL:-http://127.0.0.1:8090}"
export DATABASE_URL="${DATABASE_URL:-postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@127.0.0.1:5432/${POSTGRES_DB}}"
export BACKEND_MIRROR_LOG_FILE="${BACKEND_MIRROR_LOG_FILE:-/shared/parsers/llm-backend.log}"
export SCRIPT_OUTPUT_DIR="${SCRIPT_OUTPUT_DIR:-/shared/parsers}"
export LEGACY_SCRIPT_OUTPUT_DIRS="${LEGACY_SCRIPT_OUTPUT_DIRS:-/usr/share/nginx/html/scripts/parsers,/usr/share/nginx/html/scripts/js,/usr/share/nginx/html/scripts/runtime}"
export SCRIPT_HOST_PATH="${SCRIPT_HOST_PATH:-/usr/share/nginx/html/scripts/runtime/script_host.js}"
export APP_VERSION_JSON_PATH="${APP_VERSION_JSON_PATH:-/shared/parsers/app_version.json}"
export APP_VERSION_JSON_SEED_PATH="${APP_VERSION_JSON_SEED_PATH:-/usr/share/nginx/html/version.json}"
export APP_DOWNLOAD_PAGE_URL="${APP_DOWNLOAD_PAGE_URL:-https://yyh163.xyz/download}"
export LLM_BACKEND_UPSTREAM="${LLM_BACKEND_UPSTREAM:-127.0.0.1:8080}"
export NGINX_DNS_RESOLVER="${NGINX_DNS_RESOLVER:-127.0.0.11}"

# 单条即修与起步期校内自动灰度策略默认值（可被外部环境变量或后台配置热覆盖）
export MIN_QUEUE_SIZE="${MIN_QUEUE_SIZE:-1}"
export REPAIR_DEBOUNCE_MS="${REPAIR_DEBOUNCE_MS:-15000}"
export AUTO_CANARY_ENABLED="${AUTO_CANARY_ENABLED:-true}"
export AUTO_CANARY_MIN_SCORE="${AUTO_CANARY_MIN_SCORE:-70}"
export AUTO_CANARY_ROLLOUT_PERCENT="${AUTO_CANARY_ROLLOUT_PERCENT:-100}"
export SINGLE_SAMPLE_FORCE_SCHOOL_SCOPE="${SINGLE_SAMPLE_FORCE_SCHOOL_SCOPE:-true}"
export MAX_DAILY_AUTO_REPAIRS_PER_SCHOOL="${MAX_DAILY_AUTO_REPAIRS_PER_SCHOOL:-5}"
export AUTO_ROLLBACK_ENABLED="${AUTO_ROLLBACK_ENABLED:-true}"
export AUTO_ROLLBACK_MIN_EVENTS="${AUTO_ROLLBACK_MIN_EVENTS:-3}"
export AUTO_ROLLBACK_FAILURE_RATE="${AUTO_ROLLBACK_FAILURE_RATE:-0.5}"

case "$POSTGRES_USER" in
  ""|*[!a-zA-Z0-9_]*)
    echo "[bootstrap] POSTGRES_USER only supports letters, numbers and underscore" >&2
    exit 1
    ;;
esac
case "$POSTGRES_DB" in
  ""|*[!a-zA-Z0-9_]*)
    echo "[bootstrap] POSTGRES_DB only supports letters, numbers and underscore" >&2
    exit 1
    ;;
esac

start_postgres() {
  POSTGRES_PASSWORD_SQL=$(printf "%s" "$POSTGRES_PASSWORD" | sed "s/'/''/g")
  mkdir -p "$POSTGRES_DATA_DIR" /run/postgresql
  chown -R postgres:postgres "$POSTGRES_DATA_DIR" /run/postgresql

  # 升级保护：检测现有数据卷 PG_VERSION 与容器内 PostgreSQL 主版本是否一致，防止误启动破坏数据
  if [ -s "$POSTGRES_DATA_DIR/PG_VERSION" ]; then
    DATA_PG_MAJOR=$(cat "$POSTGRES_DATA_DIR/PG_VERSION" | tr -d '[:space:]')
    BIN_PG_MAJOR=$(su postgres -c "postgres -V" | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p' | head -n 1)
    if [ -n "$DATA_PG_MAJOR" ] && [ -n "$BIN_PG_MAJOR" ] && [ "$DATA_PG_MAJOR" != "$BIN_PG_MAJOR" ]; then
      echo "[bootstrap] ERROR: PostgreSQL 主版本不兼容！现有卷 /data/postgres 为 PG ${DATA_PG_MAJOR}，当前镜像为 PG ${BIN_PG_MAJOR}。" >&2
      echo "[bootstrap] 请勿清空 /data 卷，先使用原镜像导出 pg_dump 备份后再迁移数据，或回滚至匹配 PG ${DATA_PG_MAJOR} 的镜像。" >&2
      exit 1
    fi
  else
    su postgres -c "initdb -D '$POSTGRES_DATA_DIR' --encoding=UTF8 --locale=C"
    printf "\nlisten_addresses = '127.0.0.1'\n" >> "$POSTGRES_DATA_DIR/postgresql.conf"
  fi

  su postgres -c "pg_ctl -D '$POSTGRES_DATA_DIR' -o '-c listen_addresses=127.0.0.1' -w start"

  if ! su postgres -c "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='${POSTGRES_USER}'\"" | grep -q 1; then
    su postgres -c "psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE \\\"${POSTGRES_USER}\\\" LOGIN PASSWORD '${POSTGRES_PASSWORD_SQL}'\""
  else
    su postgres -c "psql -v ON_ERROR_STOP=1 -c \"ALTER ROLE \\\"${POSTGRES_USER}\\\" WITH PASSWORD '${POSTGRES_PASSWORD_SQL}'\""
  fi

  if ! su postgres -c "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='${POSTGRES_DB}'\"" | grep -q 1; then
    su postgres -c "createdb -O '${POSTGRES_USER}' '${POSTGRES_DB}'"
  fi
}

start_postgres
redis-server --bind 127.0.0.1 --port 6379 --dir /data --appendonly yes --save 60 1 --daemonize yes

(cd /app/script-runner && PORT=8090 SCRIPT_HOST_PATH="${SCRIPT_HOST_PATH}" node runner.js) &
RUNNER_PID=$!

(cd /app/llm-backend && PORT="${BACKEND_PORT}" node dist/main.js) &
BACKEND_PID=$!

# 启动后仅跟踪新增日志行，避免重启容器时重复回放历史大日志
tail -n 0 -F /shared/parsers/llm-backend.log /shared/parsers/nginx_access.log /shared/parsers/nginx_error.log &
TAIL_PID=$!

READY=0
TRY=0
while [ "$TRY" -lt 60 ]; do
  if wget -q -O - "http://127.0.0.1:${BACKEND_PORT}/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  TRY=$((TRY + 1))
  sleep 1
done

stop_all() {
  kill -TERM "$BACKEND_PID" >/dev/null 2>&1 || true
  kill -TERM "$RUNNER_PID" >/dev/null 2>&1 || true
  kill -TERM "$TAIL_PID" >/dev/null 2>&1 || true
  redis-cli -h 127.0.0.1 -p 6379 shutdown >/dev/null 2>&1 || true
  su postgres -c "pg_ctl -D '$POSTGRES_DATA_DIR' -m fast -w stop" >/dev/null 2>&1 || true
}

if [ "$READY" -ne 1 ]; then
  echo "[bootstrap] llm-backend health check failed" >&2
  stop_all
  exit 1
fi

trap stop_all TERM INT

# 无 TLS 部署下，客户端走 nginx 静态 /scripts/<category>/<name>.js 路径并按原始字节验签同名 .meta.json。
# 启动时对 nginx try_files 命中的目录刷新边车，保证持久卷里被修复或上传覆盖的脚本都有匹配签名。
if [ -f /app/scripts/gen-script-meta.mjs ]; then
  if node /app/scripts/gen-script-meta.mjs --fill-stale --quiet \
       --root /usr/share/nginx/html/scripts/js \
       --root /usr/share/nginx/html/scripts/parsers \
       --root /usr/share/nginx/html/scripts/runtime \
       --root "${SCRIPT_OUTPUT_DIR}"; then
    echo "[bootstrap] script meta sidecars refreshed"
  else
    echo "[bootstrap] WARN: script meta generation skipped (signing key unavailable?)" >&2
  fi
fi

sed \
  -e "s#__LLM_BACKEND_UPSTREAM__#${LLM_BACKEND_UPSTREAM}#g" \
  -e "s#__NGINX_DNS_RESOLVER__#${NGINX_DNS_RESOLVER}#g" \
  /etc/nginx/nginx.conf > /tmp/nginx.conf
nginx -t -c /tmp/nginx.conf
nginx -g "daemon off;" -c /tmp/nginx.conf &
NGINX_PID=$!

while true; do
  if ! kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
    echo "[bootstrap] llm-backend exited" >&2
    kill -TERM "$NGINX_PID" >/dev/null 2>&1 || true
    stop_all
    exit 1
  fi
  if ! kill -0 "$RUNNER_PID" >/dev/null 2>&1; then
    echo "[bootstrap] script-runner exited" >&2
    kill -TERM "$NGINX_PID" >/dev/null 2>&1 || true
    stop_all
    exit 1
  fi
  if ! kill -0 "$NGINX_PID" >/dev/null 2>&1; then
    wait "$NGINX_PID"
    break
  fi
  sleep 2
done
