#!/usr/bin/env bash
# 文件说明：Dawn Course 单容器（1Panel / Docker All-in-One）一键无损升级与自动回滚脚本。
# 核心特性：
# 1. 自动识别挂载了 /shared/parsers 与 /data 且入口为 /app/start.sh 的现有容器；
# 2. 原样继承旧容器的全部挂载卷（含 64 位匿名卷 hash）、端口映射、网络、重启策略与用户环境变量（含 POSTGRES_PASSWORD，不打印明文）；
# 3. 停机前自动在 /data/backups/ 生成 PostgreSQL 逻辑快照（pg_dump + gzip）；
# 4. 优雅停机保留旧容器为备份点，拉起新容器后自动校验 /health 与 /admin/；若失败则自动回滚启动旧容器；
# 5. 支持 --dry-run 预演、--build <server目录> 本地构建升级、--rollback 一键手动回滚。

set -euo pipefail

CONTAINER=""
TARGET_IMAGE=""
BUILD_DIR=""
DRY_RUN=0
DO_ROLLBACK=0
SKIP_PULL=0
SKIP_BACKUP=0
WAIT_SECONDS=75
STAMP="$(date +%Y%m%d-%H%M%S)"

usage() {
  cat <<'EOF'
Dawn Course 单容器一键无损升级脚本

用法：
  bash upgrade-single-container.sh [选项]

常用示例：
  # 1) 预演检查（仅查看识别到的容器、卷和端口，不做任何修改）
  bash upgrade-single-container.sh --dry-run

  # 2) 拉取原镜像最新 latest 一键无损升级（推荐，适配 1Panel 现有单容器）
  bash upgrade-single-container.sh

  # 3) 指定阿里云 ACR 镜像升级
  bash upgrade-single-container.sh --image crpi-9gmsq2s17re73ia9.cn-qingdao.personal.cr.aliyuncs.com/yyh163/dawncourse-server:latest

  # 4) 从宿主机本地 server/ 源码目录直接构建并一键升级
  bash upgrade-single-container.sh --build /path/to/DawnCourse/server

  # 5) 如需手动回退到升级前保留的旧容器
  bash upgrade-single-container.sh --rollback

选项：
  -c, --container <名>   指定容器名（省略时自动探测）
  -i, --image <镜像>     指定目标镜像（默认沿用旧容器的镜像名）
  -b, --build <目录>     从本地 Dockerfile 所在目录构建新镜像并升级
      --skip-pull        跳过 docker pull（使用本地已有镜像）
      --skip-backup      跳过升级前 pg_dump 逻辑备份（不建议）
      --wait <秒>        新容器健康检查最大等待秒数（默认 75）
      --dry-run          仅预演并打印继承配置，不执行改动
      --rollback         一键回滚到最近一次升级前保留的备份容器
  -h, --help             显示帮助信息
EOF
}

log_info() {
  printf '[dawn-upgrade] %s\n' "$*"
}

log_warn() {
  printf '[dawn-upgrade] WARN: %s\n' "$*" >&2
}

log_err() {
  printf '[dawn-upgrade] ERROR: %s\n' "$*" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -c|--container) CONTAINER="${2:-}"; shift 2 ;;
    -i|--image) TARGET_IMAGE="${2:-}"; shift 2 ;;
    -b|--build) BUILD_DIR="${2:-}"; shift 2 ;;
    --skip-pull) SKIP_PULL=1; shift ;;
    --skip-backup) SKIP_BACKUP=1; shift ;;
    --wait) WAIT_SECONDS="${2:-75}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --rollback) DO_ROLLBACK=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) log_err "未知参数: $1"; usage; exit 1 ;;
  esac
done

if ! command -v docker >/dev/null 2>&1; then
  log_err "未找到 docker 命令，请在运行容器的宿主机上执行本脚本。"
  exit 1
fi

# 自动探测现有 Dawn Course 单容器
detect_container() {
  local candidates=()
  local name mounts cmd
  while IFS= read -r name; do
    [[ -z "$name" ]] && continue
    # 跳过历史备份容器
    [[ "$name" == *-backup-* ]] && continue
    mounts="$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$name" 2>/dev/null || true)"
    cmd="$(docker inspect --format '{{json .Config.Cmd}} {{json .Config.Entrypoint}}' "$name" 2>/dev/null || true)"
    if [[ "$mounts" == *"/shared/parsers"* && "$mounts" == *"/data"* && "$cmd" == *"/app/start.sh"* ]]; then
      candidates+=("$name")
    fi
  done < <(docker ps -a --format '{{.Names}}')

  if [[ "${#candidates[@]}" -eq 1 ]]; then
    CONTAINER="${candidates[0]}"
    log_info "已自动识别目标容器: ${CONTAINER}"
  elif [[ "${#candidates[@]}" -eq 0 ]]; then
    log_err "未自动发现同时挂载 /shared/parsers 与 /data 且入口为 /app/start.sh 的容器，请使用 --container <容器名> 显式指定。"
    exit 1
  else
    log_err "发现多个候选容器: ${candidates[*]}，请使用 --container <容器名> 明确指定要升级的容器。"
    exit 1
  fi
}

if [[ -z "$CONTAINER" ]]; then
  detect_container
fi

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  log_err "容器不存在: ${CONTAINER}"
  exit 1
fi

# 手动回滚逻辑
if [[ "$DO_ROLLBACK" -eq 1 ]]; then
  BACKUP_NAME="$(docker ps -a --format '{{.Names}}' | grep -E "^${CONTAINER}-backup-[0-9]{8}-[0-9]{6}$" | sort -r | head -n 1 || true)"
  if [[ -z "$BACKUP_NAME" ]]; then
    log_err "未找到可回滚的备份容器（期望前缀 ${CONTAINER}-backup-*）。"
    exit 1
  fi
  log_info "准备将 ${CONTAINER} 回滚至备份容器: ${BACKUP_NAME}"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    log_info "[dry-run] 将停止并删除 ${CONTAINER}，重命名 ${BACKUP_NAME} -> ${CONTAINER} 并启动。"
    exit 0
  fi
  docker stop -t 30 "$CONTAINER" >/dev/null 2>&1 || true
  docker rm "$CONTAINER" >/dev/null
  docker rename "$BACKUP_NAME" "$CONTAINER"
  docker start "$CONTAINER" >/dev/null
  log_info "已回滚并重新启动旧容器 ${CONTAINER}。"
  exit 0
fi

# 采集旧容器全部关键配置
OLD_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$CONTAINER")"
OLD_STATUS="$(docker inspect --format '{{.State.Status}}' "$CONTAINER")"
RESTART_NAME="$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$CONTAINER")"
RESTART_MAX="$(docker inspect --format '{{.HostConfig.RestartPolicy.MaximumRetryCount}}' "$CONTAINER")"
NETWORK_MODE="$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$CONTAINER")"
HOSTNAME_VAL="$(docker inspect --format '{{.Config.Hostname}}' "$CONTAINER")"
OLD_SHORT_ID="$(docker inspect --format '{{slice .Id 0 12}}' "$CONTAINER")"

if [[ -z "$TARGET_IMAGE" ]]; then
  if [[ -n "$BUILD_DIR" ]]; then
    TARGET_IMAGE="dawncourse-server:local-${STAMP}"
  else
    TARGET_IMAGE="$OLD_IMAGE"
  fi
fi

# Docker 模板用 NUL 分隔字段，保留空值、空格与路径中合法的空白。
# 同时等待 inspect 的退出状态，避免把读取失败当成空配置。
read_inspect_fields() {
  local label=$1 format=$2 fd pid field
  INSPECT_FIELDS=()
  exec {fd}< <(docker inspect --format "$format" "$CONTAINER")
  pid=$!
  while IFS= read -r -d '' field <&"$fd"; do
    INSPECT_FIELDS+=("$field")
  done
  exec {fd}<&-
  if ! wait "$pid" || [[ "$field" != $'\n' ]]; then
    log_err "无法完整读取旧容器的${label}，已中止升级。"
    exit 1
  fi
}

# 收集挂载卷与绑定目录，保留真实数据目录和匿名卷名称。
MOUNT_ARGS=()
MOUNT_SUMMARY=()
read_inspect_fields "挂载" '{{range .Mounts}}{{printf "%s\000%s\000%s\000%s\000%t\000" .Type .Name .Source .Destination .RW}}{{end}}'
if (( ${#INSPECT_FIELDS[@]} % 5 != 0 )); then
  log_err "旧容器的挂载记录字段不完整，已中止升级。"
  exit 1
fi
has_data=0
has_parsers=0
for ((i = 0; i < ${#INSPECT_FIELDS[@]}; i += 5)); do
  mtype=${INSPECT_FIELDS[i]}
  mname=${INSPECT_FIELDS[i+1]}
  msrc=${INSPECT_FIELDS[i+2]}
  mdst=${INSPECT_FIELDS[i+3]}
  mrw=${INSPECT_FIELDS[i+4]}
  case "$mtype" in
    bind)
      mount_source=$msrc
      [[ "$mount_source" == /* ]] || { log_err "旧容器的绑定挂载缺少有效源路径。"; exit 1; }
      ;;
    volume)
      mount_source=$mname
      [[ "$mount_source" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { log_err "旧容器的卷挂载缺少有效卷名。"; exit 1; }
      ;;
    *)
      log_err "旧容器存在无法继承的挂载类型，已中止升级。"
      exit 1
      ;;
  esac
  if [[ "$mdst" != /* || "$mdst" == *:* || "$mount_source" == *:* ]]; then
    log_err "旧容器的挂载路径无法通过 -v 原样继承，已中止升级。"
    exit 1
  fi
  case "$mrw" in
    true) local_mode=rw ;;
    false) local_mode=ro ;;
    *) log_err "旧容器的挂载缺少有效读写属性。"; exit 1 ;;
  esac
  case "$mdst" in
    /data) has_data=1 ;;
    /shared/parsers) has_parsers=1 ;;
  esac
  MOUNT_ARGS+=(-v "${mount_source}:${mdst}:${local_mode}")
  MOUNT_SUMMARY+=("${mtype} ${mount_source} -> ${mdst} (${local_mode})")
done
if (( !has_data || !has_parsers )); then
  log_err "旧容器缺少 /data 或 /shared/parsers 数据挂载，已中止升级。"
  exit 1
fi

# 验证端口适合原样传给 docker run，避免未知配置进入停机流程。
valid_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( 10#$1 <= 65535 ))
}

# 对于动态分配的宿主机端口，从旧容器实际监听配置取回唯一端口。
resolve_published_port() {
  local container_port=$1 host_ip=$2 candidate resolved="" j
  read_inspect_fields "实际发布端口" '{{range $p, $conf := .NetworkSettings.Ports}}{{range $conf}}{{printf "%s\000%s\000%s\000" $p .HostIp .HostPort}}{{end}}{{end}}'
  if (( ${#INSPECT_FIELDS[@]} % 3 != 0 )); then
    return 1
  fi
  for ((j = 0; j < ${#INSPECT_FIELDS[@]}; j += 3)); do
    [[ "${INSPECT_FIELDS[j]}" == "$container_port" ]] || continue
    [[ -z "$host_ip" || "${INSPECT_FIELDS[j+1]}" == "$host_ip" ]] || continue
    candidate=${INSPECT_FIELDS[j+2]}
    if ! valid_port "$candidate" || [[ -n "$resolved" && "$resolved" != "$candidate" ]]; then
      return 1
    fi
    resolved=$candidate
  done
  [[ -n "$resolved" ]] || return 1
  printf '%s\n' "$resolved"
}

# 收集端口映射，保留空 HostIp 的缺省语义与明确绑定的地址。
PORT_ARGS=()
PORT_SUMMARY=()
read_inspect_fields "端口映射" '{{range $p, $conf := .HostConfig.PortBindings}}{{range $conf}}{{printf "%s\000%s\000%s\000" $p .HostIp .HostPort}}{{end}}{{end}}'
if (( ${#INSPECT_FIELDS[@]} % 3 != 0 )); then
  log_err "旧容器的端口记录字段不完整，已中止升级。"
  exit 1
fi
for ((i = 0; i < ${#INSPECT_FIELDS[@]}; i += 3)); do
  cport=${INSPECT_FIELDS[i]}
  hip=${INSPECT_FIELDS[i+1]}
  hport=${INSPECT_FIELDS[i+2]}
  if [[ ! "$cport" =~ ^[0-9]+/(tcp|udp|sctp)$ ]] || ! valid_port "${cport%/*}"; then
    log_err "旧容器的端口映射缺少有效容器端口，已中止升级。"
    exit 1
  fi
  if [[ -z "$hport" || "$hport" == 0 ]] && ! hport="$(resolve_published_port "$cport" "$hip")"; then
    log_err "旧容器的动态宿主机端口无法唯一识别，已中止升级。"
    exit 1
  fi
  if ! valid_port "$hport"; then
    log_err "旧容器的端口映射缺少有效宿主机端口，已中止升级。"
    exit 1
  fi
  if [[ -z "$hip" ]]; then
    port_binding="${hport}:${cport}"
  elif [[ "$hip" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    port_binding="${hip}:${hport}:${cport}"
  elif [[ "$hip" == *:* && "$hip" =~ ^[0-9a-fA-F:.]+$ ]]; then
    port_binding="[${hip}]:${hport}:${cport}"
  else
    log_err "旧容器的端口映射存在无法继承的宿主机地址，已中止升级。"
    exit 1
  fi
  PORT_ARGS+=(-p "$port_binding")
  PORT_SUMMARY+=("$port_binding")
done

# 收集环境变量（过滤镜像内置基础变量，保留用户业务配置且脱敏展示键名）
ENV_ARGS=()
ENV_KEYS=()
while IFS= read -r env_line; do
  [[ -z "$env_line" ]] && continue
  env_key="${env_line%%=*}"
  case "$env_key" in
    PATH|NGINX_VERSION|PKG_RELEASE|DYNPKG_RELEASE|NJS_VERSION|NJS_RELEASE|ACME_VERSION|NODE_VERSION|YARN_VERSION)
      continue
      ;;
  esac
  ENV_ARGS+=(-e "$env_line")
  ENV_KEYS+=("$env_key")
done < <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER")

# 收集额外 Host 映射
EXTRA_HOST_ARGS=()
while IFS= read -r hline; do
  [[ -z "$hline" ]] && continue
  EXTRA_HOST_ARGS+=(--add-host "$hline")
done < <(docker inspect --format '{{range .HostConfig.ExtraHosts}}{{println .}}{{end}}' "$CONTAINER")

# 组装重启策略与网络参数
RUN_OPTS=()
if [[ -n "$RESTART_NAME" && "$RESTART_NAME" != "no" ]]; then
  if [[ "$RESTART_NAME" == "on-failure" && -n "$RESTART_MAX" && "$RESTART_MAX" -gt 0 ]]; then
    RUN_OPTS+=(--restart "on-failure:${RESTART_MAX}")
  else
    RUN_OPTS+=(--restart "$RESTART_NAME")
  fi
fi

if [[ -n "$NETWORK_MODE" && "$NETWORK_MODE" != "default" && "$NETWORK_MODE" != "bridge" ]]; then
  RUN_OPTS+=(--network "$NETWORK_MODE")
fi

# 若原容器显式设置了非容器短 ID 的自定义主机名，则一并继承
if [[ -n "$HOSTNAME_VAL" && "$HOSTNAME_VAL" != "$OLD_SHORT_ID" ]]; then
  RUN_OPTS+=(--hostname "$HOSTNAME_VAL")
fi

log_info "================ 升级预检摘要 ================"
log_info "容器名称 : ${CONTAINER} (当前状态: ${OLD_STATUS})"
log_info "原镜像   : ${OLD_IMAGE}"
log_info "目标镜像 : ${TARGET_IMAGE}"
log_info "保留挂载 : ${#MOUNT_SUMMARY[@]} 项"
for line in "${MOUNT_SUMMARY[@]}"; do
  log_info "  - ${line}"
done
log_info "保留端口 : ${PORT_SUMMARY[*]:-(无显式端口映射)}"
log_info "保留环境变量键(值已脱敏): ${ENV_KEYS[*]:-(无)}"
log_info "重启策略 : ${RESTART_NAME:-no} | 网络模式: ${NETWORK_MODE:-bridge}"
log_info "=============================================="

if [[ "$DRY_RUN" -eq 1 ]]; then
  log_info "[dry-run] 预演完成，未执行任何修改。确认无误后移除 --dry-run 即可一键升级。"
  exit 0
fi

# 步骤 1：构建或拉取目标镜像
if [[ -n "$BUILD_DIR" ]]; then
  if [[ ! -f "${BUILD_DIR}/Dockerfile" ]]; then
    log_err "指定目录未找到 Dockerfile: ${BUILD_DIR}"
    exit 1
  fi
  log_info "正在从本地目录构建新镜像: ${BUILD_DIR} -> ${TARGET_IMAGE}"
  docker build -t "$TARGET_IMAGE" "$BUILD_DIR"
elif [[ "$SKIP_PULL" -eq 0 ]]; then
  log_info "正在拉取最新镜像: ${TARGET_IMAGE}"
  docker pull "$TARGET_IMAGE"
else
  log_info "已按 --skip-pull 跳过镜像拉取，使用本地镜像: ${TARGET_IMAGE}"
fi

# 步骤 2：升级前热备份 PostgreSQL 到持久化卷 /data/backups/
if [[ "$SKIP_BACKUP" -eq 0 && "$OLD_STATUS" == "running" ]]; then
  BACKUP_FILE="/data/backups/pre-upgrade-${STAMP}.sql.gz"
  log_info "正在执行升级前 PostgreSQL 热备份 -> 容器卷 ${BACKUP_FILE}"
  if docker exec "$CONTAINER" sh -c '
    backup_file=$1
    umask 077
    mkdir -p "${backup_file%/*}" || exit 1
    workdir=$(mktemp -d "${backup_file}.tmp.XXXXXX") || exit 1
    trap '\''rm -f "$workdir/dump" "$workdir/compressed"; rmdir "$workdir"'\'' 0
    trap "exit 1" HUP INT TERM

    # 容器使用 POSIX sh，独立检查转储与压缩后再同目录发布。
    su postgres -c "pg_dump -d \"\${POSTGRES_DB:-dawn_course}\"" > "$workdir/dump" &&
      gzip -c < "$workdir/dump" > "$workdir/compressed" &&
      [ ! -d "$backup_file" ] &&
      mv -f "$workdir/compressed" "$backup_file"
  ' sh "$BACKUP_FILE"; then
    log_info "数据库热备份成功: ${BACKUP_FILE}"
  else
    log_warn "数据库热备份失败，为安全起见中止升级。如需跳过可排查后重试或显式传 --skip-backup。"
    exit 1
  fi
else
  log_warn "已跳过升级前数据库热备份（容器未运行或指定了 --skip-backup）。"
fi

# 步骤 3：优雅停机并保留旧容器作为回滚点
BACKUP_CONTAINER="${CONTAINER}-backup-${STAMP}"
if [[ "$OLD_STATUS" == "running" ]]; then
  log_info "正在优雅停止旧容器（等待 PostgreSQL / Redis 安全落盘）..."
  docker stop -t 30 "$CONTAINER" >/dev/null
fi
docker rename "$CONTAINER" "$BACKUP_CONTAINER"
log_info "旧容器已保留为回滚点: ${BACKUP_CONTAINER}"

rollback_on_failure() {
  log_err "新容器未能通过健康验证，正在自动回滚到旧容器 ${BACKUP_CONTAINER}..."
  docker logs --tail 60 "$CONTAINER" 2>&1 || true
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker rename "$BACKUP_CONTAINER" "$CONTAINER"
  docker start "$CONTAINER" >/dev/null
  log_warn "自动回滚完成，旧版本服务已恢复运行。"
  exit 1
}

# 步骤 4：使用完全一致的卷、端口与环境变量拉起新容器
log_info "正在启动升级后的新容器: ${CONTAINER}"
if ! docker run -d \
  --name "$CONTAINER" \
  "${RUN_OPTS[@]}" \
  "${MOUNT_ARGS[@]}" \
  "${PORT_ARGS[@]}" \
  "${ENV_ARGS[@]}" \
  "${EXTRA_HOST_ARGS[@]}" \
  "$TARGET_IMAGE" >/dev/null; then
  rollback_on_failure
fi

# 步骤 5：自动探测 /health 与新版 /admin/ 可用性
log_info "正在等待新容器启动并执行健康检查（最多 ${WAIT_SECONDS}s，期间自动应用 010 数据库迁移）..."
ELAPSED=0
HEALTHY=0
while [[ "$ELAPSED" -lt "$WAIT_SECONDS" ]]; do
  state="$(docker inspect --format '{{.State.Status}}' "$CONTAINER" 2>/dev/null || echo 'dead')"
  if [[ "$state" != "running" ]]; then
    log_err "新容器意外退出（状态: ${state}）。"
    rollback_on_failure
  fi
  if docker exec "$CONTAINER" wget -q -O - http://127.0.0.1/health >/dev/null 2>&1 \
    && docker exec "$CONTAINER" wget -q -O - http://127.0.0.1/admin/ >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 2
  ELAPSED=$((ELAPSED + 2))
done

if [[ "$HEALTHY" -ne 1 ]]; then
  log_err "等待 ${WAIT_SECONDS}s 后健康检查仍未通过。"
  rollback_on_failure
fi

log_info "升级成功！新容器 ${CONTAINER} 已通过 /health 与新版 /admin/ 校验。"
log_info "提示："
log_info "  1. 旧容器备份点已保留为 ${BACKUP_CONTAINER}，确认运行稳定后可手动删除："
log_info "     docker rm ${BACKUP_CONTAINER}"
log_info "  2. 如需随时一键回滚到旧版："
log_info "     bash upgrade-single-container.sh --container ${CONTAINER} --rollback"
log_info "  3. 升级前数据库快照位于持久化卷内 /data/backups/pre-upgrade-${STAMP}.sql.gz"
