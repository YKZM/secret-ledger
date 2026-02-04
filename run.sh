#!/bin/bash
#
# mw —— 后台启动脚本（macOS / Linux）
#
# 为什么需要它：
#   `node bin/mw.js ui &` 这种写法，shell 一退出进程就被回收，
#   表现是「刚还能访问，过一会儿 Failed to fetch」。
#   这个脚本用 nohup + setsid 把它彻底脱离终端。
#
# 用法：
#   ./run.sh              启动（默认端口 8787，示例数据）
#   ./run.sh --real       启动（用你的真实清单，不是示例）
#   ./run.sh stop         停掉
#   ./run.sh status       看状态
#   ./run.sh logs         看日志

set -u
cd "$(dirname "$0")"

PID_FILE=".mw/server.pid"
LOG_FILE=".mw/server.log"
PORT="${MW_PORT:-8787}"

stop_server() {
  if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE" 2>/dev/null)
    if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null
      sleep 1
      kill -9 "$PID" 2>/dev/null
    fi
    rm -f "$PID_FILE"
  fi
  # 兜底：把还在跑的 mw ui 都停掉
  pkill -f "bin/mw.js ui" 2>/dev/null
}

case "${1:-start}" in
  stop)
    stop_server
    echo "已停止"
    ;;

  status)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE" 2>/dev/null)" 2>/dev/null; then
      echo "运行中 (pid $(cat "$PID_FILE"))  http://127.0.0.1:${PORT}/"
    else
      echo "没在跑"
    fi
    ;;

  logs)
    tail -f "$LOG_FILE" 2>/dev/null || echo "没有日志"
    ;;

  start|*)
    stop_server
    mkdir -p .mw

    # --real 用真实清单；否则用示例数据
    if [ "${1:-}" = "--real" ] || [ "${MW_REAL:-}" = "1" ]; then
      ROOT_ARGS=()
      LABEL="真实清单"
    else
      # 示例数据不存在就铺一份
      [ -f ".mw/demo/mw.yaml" ] || node bin/mw.js demo >/dev/null 2>&1
      ROOT_ARGS=(--root .mw/demo)
      LABEL="示例数据"
    fi

    # nohup + setsid：彻底脱离终端，shell 退出也不死
    if command -v setsid >/dev/null 2>&1; then
      setsid nohup node bin/mw.js ui "${ROOT_ARGS[@]}" \
        --no-auth --no-browser --port "$PORT" >"$LOG_FILE" 2>&1 &
    else
      nohup node bin/mw.js ui "${ROOT_ARGS[@]}" \
        --no-auth --no-browser --port "$PORT" >"$LOG_FILE" 2>&1 < /dev/null &
    fi
    echo $! > "$PID_FILE"

    # 等它起来
    for _ in $(seq 1 25); do
      sleep 0.2
      if curl -sf -o /dev/null "http://127.0.0.1:${PORT}/api/health" 2>/dev/null; then
        echo "已启动（${LABEL}）  http://127.0.0.1:${PORT}/"
        echo "  pid $(cat "$PID_FILE")   日志 .mw/server.log"
        exit 0
      fi
    done
    echo "启动失败，日志："
    tail -20 "$LOG_FILE"
    exit 1
    ;;
esac
