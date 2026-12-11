#!/usr/bin/env bash
# 风电场齿轮箱振动诊断面板 + 停机检修服务 —— 本机自启入口（零运行时依赖，仅需 Node >= 20）
# 用法：./start.sh            前台启动（默认 127.0.0.1:8787）
#       WF_PORT=9000 ./start.sh
set -euo pipefail
cd "$(dirname "$0")"

PORT="${WF_PORT:-8787}"
HOST="${WF_HOST:-127.0.0.1}"
export WF_PORT="$PORT" WF_HOST="$HOST"

echo "============================================================"
echo " 风电场齿轮箱高频振动诊断面板 + 停机检修服务"
echo " 面板首页（机组目录）: http://${HOST}:${PORT}/"
echo " 单机诊断工作台      : http://${HOST}:${PORT}/diag.html?id=WT-01"
echo " 按 Ctrl+C 停止"
echo "============================================================"

exec node server/server.js
