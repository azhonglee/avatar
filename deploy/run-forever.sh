#!/usr/bin/env bash
# 没有 systemd 的开发机（容器类环境）用这个：带 flock 单实例锁且崩溃自动重启，日志写到数据目录。
# 用法（与 `bin/pa run` 共用同一把锁，重复执行自动退出；停止可运行 `bin/pa stop`）：
#   nohup deploy/run-forever.sh >/dev/null 2>&1 &
# 说明：若 config.yaml 自定义了非默认 data_dir，请配套设置 PA_LOCK 与 PA_LOG 与之对齐。
# 停止：运行 `bin/pa stop` 或 kill 这个脚本的进程（会把 TERM 转发给 pa）。
set -u
umask 077
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
DEFAULT_DIR="$HOME/.personal-agent"
LOG="${PA_LOG:-$DEFAULT_DIR/logs/daemon.log}"
LOCK="${PA_LOCK:-$DEFAULT_DIR/daemon.lock}"
LOG_DIR="$(dirname "$LOG")"
LOCK_DIR="$(dirname "$LOCK")"

mkdir -p "$LOG_DIR" "$LOCK_DIR"
chmod_if_private() {
  case "$1" in
    "$DEFAULT_DIR"|"$DEFAULT_DIR"/*)
      chmod 0700 "$1" 2>/dev/null || true
      ;;
  esac
}
chmod_if_private "$DEFAULT_DIR"
chmod_if_private "$LOG_DIR"
chmod_if_private "$LOCK_DIR"

if ! command -v flock >/dev/null 2>&1; then
  echo "错误：未找到 flock 命令，无法启用单实例锁" >&2
  exit 127
fi

exec 9>>"$LOCK"
flock -n 9
rc=$?
if [ "$rc" -eq 1 ]; then
  exit 0
elif [ "$rc" -ne 0 ]; then
  echo "错误：获取进程锁失败（flock 退出码 $rc）" >&2
  exit "$rc"
fi
printf '%s\n' "$$" >"$LOCK"

child=0
sleeper=0
stopping=0
on_stop() {
  stopping=1
  if [ "$sleeper" -ne 0 ]; then
    kill -TERM "$sleeper" 2>/dev/null || true
  fi
  if [ "$child" -ne 0 ]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit 0
}
trap on_stop TERM INT

while [ "$stopping" -eq 0 ]; do
  env -u PA_LOCK -u PA_LOG -u PA_DAEMON_READY_FILE -u PA_RESTART_DELAY_MS \
    "$ROOT/bin/pa" run -v >>"$LOG" 2>&1 9>&- &
  child=$!
  wait "$child"
  rc=$?
  child=0
  [ "$stopping" -ne 0 ] && break
  echo "{\"t\":\"$(date -Iseconds)\",\"level\":\"warn\",\"msg\":\"pa 退出（$rc），10 秒后重启\"}" >>"$LOG"
  sleep 10 9>&- &
  sleeper=$!
  wait "$sleeper" 2>/dev/null || true
  sleeper=0
done
