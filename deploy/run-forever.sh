#!/usr/bin/env bash
# 兼容封装脚本：`bin/pa run` 现已内置 flock 单实例锁、后台常驻、崩溃自动重启与日志轮转，
# 且自动按 config.yaml 的实际 data_dir 定位锁与日志（不再硬编码 ~/.personal-agent）。
# 推荐直接使用 `bin/pa run` / `bin/pa stop`（前台输出加 `-v`）。
set -eu
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
exec "$ROOT/bin/pa" run "$@"
