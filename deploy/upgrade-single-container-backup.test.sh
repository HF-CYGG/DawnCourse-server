#!/usr/bin/env bash
# 文件说明：使用假 Docker 和假 pg_dump 验证升级前热备份，无需 Docker 或数据库。
set -euo pipefail

upgrade="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/upgrade-single-container.sh"
scratch_root="$(cd -- "${DAWN_BACKUP_TEST_TMPDIR:-${TMPDIR:-/tmp}}" && pwd -P)"
scratch="$(mktemp -d "$scratch_root/dawn-backup-test.XXXXXX")"
[[ "$(cd -- "$scratch" && pwd -P)" == "$scratch_root"/dawn-backup-test.* ]]
trap 'rm -rf -- "$scratch"' EXIT
bin="$scratch/bin"
mkdir "$bin"
export FIXTURE_GZIP="$(command -v gzip)" FIXTURE_MV="$(command -v mv)"
export FIXTURE_STAMP="20261214-010203"
export FIXTURE_VOLUME="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

# 将容器内 POSIX sh 的备份路径映射到隔离目录，其余 Docker 操作只记录。
cat > "$bin/docker" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' "$1" >> "$FIXTURE_DIR/calls"
case "$1" in
  inspect)
    if [ "${2-}" != "--format" ]; then
      [ "$2" = "fixture-container" ]
      exit
    fi
    case "$3" in
      '{{.Config.Image}}') printf '%s\n' fixture-image ;;
      '{{.State.Status}}') printf '%s\n' running ;;
      '{{range .Mounts}}'*)
        [ "$FIXTURE_MODE" != mount-inspect-failed ] || exit 93
        case "$FIXTURE_MODE" in
          unsupported-mount) printf '%s\000' tmpfs '' '' /data true ;;
          empty-bind-source) printf '%s\000' bind '' '' /data true ;;
          missing-data) ;;
          *) printf '%s\000' bind '' '/srv/Dawn Data' /data true ;;
        esac
        printf '%s\000' volume "$FIXTURE_VOLUME" "/docker/volumes/$FIXTURE_VOLUME" /shared/parsers true
        printf '%s\000' bind '' '/srv/Read Only' '/fixture assets' false
        printf '%s\000' volume 'fixture-cache' '/docker/volumes/fixture-cache' /cache false
        printf '\n'
        ;;
      '{{range $p, $conf := .HostConfig.PortBindings}}'*)
        printf '%s\000' '80/tcp' '' 10000 '15000/tcp' 127.0.0.1 16000 '18000/tcp' '::1' 17000 '83/udp' '' ''
        printf '\n'
        ;;
      '{{range $p, $conf := .NetworkSettings.Ports}}'*)
        if [ "$FIXTURE_MODE" != "missing-port" ]; then
          printf '%s\000' '83/udp' '0.0.0.0' 49153 '83/udp' '::' 49153
        fi
        printf '\n'
        ;;
    esac
    ;;
  exec)
    [ "$2" = "fixture-container" ]
    if [ "$3" = "sh" ]; then
      [ "$4" = "-c" ] && [ "$6" = "sh" ]
      [ "$7" = "/data/backups/pre-upgrade-$FIXTURE_STAMP.sql.gz" ]
      printf '%s\n' backup >> "$FIXTURE_DIR/calls"
      exec "${DAWN_BACKUP_TEST_SH:-sh}" -c "$5" sh "$FIXTURE_BACKUP"
    fi
    [ "$3" = "wget" ] && [ "$4" = "-q" ] && [ "$5" = "-O" ] && [ "$6" = "-" ]
    case "$7" in
      http://127.0.0.1/health|http://127.0.0.1/admin/) exit 0 ;;
      *) exit 92 ;;
    esac
    ;;
  stop)
    case "$FIXTURE_MODE" in
      success) "$FIXTURE_GZIP" -t "$FIXTURE_BACKUP" ;;
      skip-backup) [ ! -e "$FIXTURE_BACKUP" ] ;;
      *) exit 91 ;;
    esac
    ;;
  rename) ;;
  run) shift; printf '%s\n' "$@" > "$FIXTURE_DIR/run-args" ;;
  *) exit 90 ;;
esac
EOF

# 假 su 核对 postgresql 用户并执行真实的命令串，让假 pg_dump 能产生部分输出。
cat > "$bin/su" <<'EOF'
#!/bin/sh
set -eu
[ "$1" = "postgres" ] && [ "$2" = "-c" ]
exec "${DAWN_BACKUP_TEST_SH:-sh}" -c "$3"
EOF
cat > "$bin/pg_dump" <<'EOF'
#!/bin/sh
set -eu
[ "$#" -eq 2 ] && [ "$1" = "-d" ] && [ "$2" = "${POSTGRES_DB:-dawn_course}" ]
printf '%s\n' pg_dump >> "$FIXTURE_DIR/calls"
printf '%s\n' '-- fixture SQL'
[ "$FIXTURE_MODE" != "dump-failure" ] || exit 23
EOF
cat > "$bin/gzip" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' gzip >> "$FIXTURE_DIR/calls"
if [ "$FIXTURE_MODE" = "gzip-failure" ]; then
  printf '%s' partial-gzip
  exit 24
fi
exec "$FIXTURE_GZIP" "$@"
EOF
cat > "$bin/mv" <<'EOF'
#!/bin/sh
set -eu
printf '%s\n' mv >> "$FIXTURE_DIR/calls"
[ "$FIXTURE_MODE" != "publish-failure" ] || exit 25
exec "$FIXTURE_MV" "$@"
EOF
cat > "$bin/date" <<'EOF'
#!/bin/sh
printf '%s\n' "$FIXTURE_STAMP"
EOF
chmod +x "$bin/"*
export PATH="$bin:$PATH"
[[ "$(command -v docker)" == "$bin/docker" ]]
unset POSTGRES_DB

# 每个场景的文件和 Docker 调用完全隔离。
for mode in dump-failure gzip-failure publish-failure success skip-backup dry-run \
  unsupported-mount empty-bind-source missing-data mount-inspect-failed missing-port; do
  export FIXTURE_MODE="$mode"
  export FIXTURE_DIR="$scratch/$mode"
  export FIXTURE_BACKUP="$FIXTURE_DIR/backups/pre-upgrade-$FIXTURE_STAMP.sql.gz"
  mkdir "$FIXTURE_DIR"
  flags=(--container fixture-container --skip-pull --wait 2)
  case "$mode" in
    success) export POSTGRES_DB='fixture db' ;;
    skip-backup) flags+=(--skip-backup) ;;
    dry-run) flags+=(--dry-run) ;;
  esac
  status=0
  "$BASH" "$upgrade" "${flags[@]}" > "$FIXTURE_DIR/upgrade.log" 2>&1 || status=$?
  grep -qx inspect "$FIXTURE_DIR/calls"
  case "$mode" in
    *-failure)
      [[ "$status" -eq 1 && ! -e "$FIXTURE_BACKUP" ]]
      grep -qx pg_dump "$FIXTURE_DIR/calls"
      grep -q '数据库热备份失败' "$FIXTURE_DIR/upgrade.log"
      ! grep -Eq '^(stop|rename|run)$' "$FIXTURE_DIR/calls" || exit 1
      case "$mode" in
        dump-failure) ! grep -qx gzip "$FIXTURE_DIR/calls" || exit 1 ;;
        gzip-failure) grep -qx gzip "$FIXTURE_DIR/calls"; ! grep -qx mv "$FIXTURE_DIR/calls" || exit 1 ;;
        publish-failure) grep -qx mv "$FIXTURE_DIR/calls" ;;
      esac
      ;;
    success)
      [[ "$status" -eq 0 ]]
      [[ "$("$FIXTURE_GZIP" -dc "$FIXTURE_BACKUP")" == '-- fixture SQL' ]]
      [[ "$(grep -E '^(backup|pg_dump|gzip|mv|stop|rename|run)$' "$FIXTURE_DIR/calls")" == \
        $'backup\npg_dump\ngzip\nmv\nstop\nrename\nrun' ]]
      # 比较每一个 argv，防止路径拆词、权限翻转或地址和端口丢失。
      printf '%s\n' -d --name fixture-container \
        -v '/srv/Dawn Data:/data:rw' -v "$FIXTURE_VOLUME:/shared/parsers:rw" \
        -v '/srv/Read Only:/fixture assets:ro' -v 'fixture-cache:/cache:ro' \
        -p '10000:80/tcp' -p '127.0.0.1:16000:15000/tcp' \
        -p '[::1]:17000:18000/tcp' -p '49153:83/udp' \
        fixture-image > "$FIXTURE_DIR/expected-run-args"
      diff -u "$FIXTURE_DIR/expected-run-args" "$FIXTURE_DIR/run-args"
      ;;
    skip-backup)
      [[ "$status" -eq 0 && ! -e "$FIXTURE_BACKUP" ]]
      ! grep -qx backup "$FIXTURE_DIR/calls" || exit 1
      grep -qx stop "$FIXTURE_DIR/calls"
      grep -qx rename "$FIXTURE_DIR/calls"
      ;;
    dry-run)
      [[ "$status" -eq 0 && ! -e "$FIXTURE_BACKUP" ]]
      ! grep -Eq '^(exec|stop|rename|run)$' "$FIXTURE_DIR/calls" || exit 1
      ;;
    *)
      [[ "$status" -eq 1 && ! -e "$FIXTURE_BACKUP" ]]
      grep -Eq '已中止升级|缺少有效源路径' "$FIXTURE_DIR/upgrade.log"
      ! grep -Eq '^(exec|stop|rename|run)$' "$FIXTURE_DIR/calls" || exit 1
      ;;
  esac
  # 确认失败或成功退出后都没有误留中间文件。
  [[ -z "$(find "$FIXTURE_DIR" -name '*.tmp.*' -print)" ]]
  printf '通过：%s\n' "$mode"
done
